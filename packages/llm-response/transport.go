package response

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

const modelIdleTimeout = 30 * time.Minute

// Each request pipe owns its connections. Closing it cannot replay a request.
type ModelClient struct {
	BaseURL, APIKey, Priority string
	HTTP                      *http.Client
}

func Client(input *Object) *ModelClient {
	base, key, priority := "http://localhost:8080/v1", "local", "normal"
	if input.Has("baseURL") {
		base = text(input.Get("baseURL"))
	}
	if input.Has("apiKey") {
		key = text(input.Get("apiKey"))
	}
	if input.Has("priority") {
		priority = text(input.Get("priority"))
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	idleTimeout := modelIdleTimeout
	if input.Has("idleTimeoutMs") {
		n := num(input.Get("idleTimeoutMs"))
		if finite(n) && n >= 0 {
			idleTimeout = milliseconds(n)
		}
	}
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = idleTimeout
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := (&net.Dialer{Timeout: idleTimeout, KeepAlive: 30 * time.Second}).DialContext(ctx, network, address)
		if err != nil {
			return nil, err
		}
		return &idleConnection{Conn: conn, timeout: idleTimeout}, nil
	}
	return &ModelClient{base, key, priority, &http.Client{Transport: transport}}
}

type idleConnection struct {
	net.Conn
	timeout time.Duration
}

func (c *idleConnection) Read(b []byte) (int, error) {
	if c.timeout > 0 {
		_ = c.SetReadDeadline(time.Now().Add(c.timeout))
	}
	return c.Conn.Read(b)
}

func (c *idleConnection) Write(b []byte) (int, error) {
	if c.timeout > 0 {
		_ = c.SetWriteDeadline(time.Now().Add(c.timeout))
	}
	return c.Conn.Write(b)
}

// ProviderError retains the status, headers and provider payload used by callers.
type ProviderError struct {
	Message string
	Status  int
	Headers http.Header
	Detail  any
	Body    string
}

func (e *ProviderError) Error() string { return e.Message }
func (e *ProviderError) Value() *Object {
	headers := New()
	for k, v := range e.Headers {
		headers.Set(strings.ToLower(k), strings.Join(v, ", "))
	}
	out := New("message", e.Message, "headers", headers, "error", e.Detail, "body", e.Body)
	if e.Status != 0 {
		out.Set("status", e.Status)
	}
	for _, key := range []string{"code", "param", "type"} {
		if obj(e.Detail).Has(key) {
			out.Set(key, obj(e.Detail).Get(key))
		}
	}
	if id := e.Headers.Get("x-request-id"); id != "" {
		out.Set("requestID", id)
	}
	return out
}
func errorValue(err error) *Object {
	var loop *LoopError
	if errors.As(err, &loop) {
		return New("message", loop.Error(), "name", "LLMOutputLoopError", "detection", loop.Detection)
	}
	var provider *ProviderError
	if errors.As(err, &provider) {
		return provider.Value()
	}
	return New("message", err.Error())
}
func providerError(status int, headers http.Header, data []byte) *ProviderError {
	value, _ := j.Decode(data)
	detail := obj(value).Get("error")
	if detail == nil {
		detail = value
	}
	message := text(obj(detail).Get("message"))
	if message == "" {
		message = string(data)
	}
	if status != 0 {
		message = fmt.Sprintf("%d %s", status, message)
	}
	return &ProviderError{Message: message, Status: status, Headers: headers, Detail: detail, Body: string(data)}
}
func (c *ModelClient) request(ctx context.Context, method, path string, body *Object, headers *Object) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(j.Encode(body))
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+path, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	if method == "POST" || path == "/models" {
		req.Header.Set("x-inference-priority", c.Priority)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, key := range headers.Keys() {
		req.Header.Set(key, j.String(headers.Get(key)))
	}
	return c.HTTP.Do(req)
}
func readJSON(res *http.Response) (any, error) {
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, providerError(res.StatusCode, res.Header, data)
	}
	return j.Decode(data)
}
func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(max(0, d))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-timer.C:
		return nil
	}
}
func floatHeader(value string) (float64, bool) {
	// JavaScript parseFloat accepts a numeric prefix, including fractional seconds.
	match := numberPrefix.FindString(strings.TrimSpace(value))
	if match == "" {
		return 0, false
	}
	n, err := strconv.ParseFloat(match, 64)
	return n, err == nil && finite(n)
}
func retryDelay(headers http.Header, attempt int, rateLimit bool) time.Duration {
	if n, ok := floatHeader(headers.Get("retry-after-ms")); ok && (!rateLimit || n >= 0) && (rateLimit || n != 0 || headers.Get("retry-after") == "") {
		return milliseconds(n)
	}
	if value := headers.Get("retry-after"); value != "" {
		if n, ok := floatHeader(value); ok && (!rateLimit || n >= 0) {
			return milliseconds(n * 1000)
		}
		if date, err := http.ParseTime(value); err == nil {
			return max(0, time.Until(date))
		}
	}
	if rateLimit {
		remaining, ok := floatHeader(headers.Get("x-ratelimit-remaining-tokens-minute"))
		_, hasLimit := floatHeader(headers.Get("x-ratelimit-limit-tokens-minute"))
		if (ok && remaining == 0) || hasLimit {
			return 65 * time.Second
		}
		return milliseconds(math.Min(65000, 5000*math.Pow(2, float64(attempt))))
	}
	return milliseconds(math.Min(8000, 500*math.Pow(2, float64(attempt))) * (1 - rand.Float64()*.25))
}
func milliseconds(n float64) time.Duration {
	if !finite(n) || n <= 0 {
		return 0
	}
	if n >= float64(math.MaxInt64)/float64(time.Millisecond) {
		return time.Duration(math.MaxInt64)
	}
	return time.Duration(n * float64(time.Millisecond))
}

func retryable(status int, headers http.Header) bool {
	switch headers.Get("x-should-retry") {
	case "true":
		return true
	case "false":
		return false
	}
	return status == 408 || status == 409 || status == 429 || status >= 500
}
