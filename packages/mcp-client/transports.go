package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var authFailure = regexp.MustCompile(`\b(401|403|auth|credential|token)\b`)
var timeoutFailure = regexp.MustCompile(`timed?[\s\p{Z}\v\x{feff}]*out|timeout|deadline exceeded`)

// MCP endpoints come from Clara's config, never machine proxy variables.
var directHTTP = func() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return transport
}()

func failureReason(err error) string {
	var failure *callFailure
	if errors.As(err, &failure) {
		err = failure.cause
	}
	text := strings.ToLower(err.Error())
	switch {
	case authFailure.MatchString(text):
		return "authentication_failed"
	case timeoutFailure.MatchString(text):
		return "timeout"
	case strings.Contains(text, "connection refused") || strings.Contains(text, "econnrefused"):
		return "connection_refused"
	case strings.Contains(text, "invalid") || strings.Contains(text, "parse") || strings.Contains(text, "protocol") || strings.Contains(text, "json"):
		return "invalid_response"
	default:
		return "connection_failed"
	}
}
func endpoint(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", errors.New("HTTP MCP URL must use http(s)")
	}
	normalized := parsed.String()
	if parsed.RawQuery == "" && parsed.Fragment == "" {
		normalized = strings.TrimRight(normalized, "/")
	}
	return normalized, nil
}

// Configured headers stay on their configured origin, including redirects.
type headersTransport struct {
	origin  *url.URL
	headers map[string]string
}

func (t headersTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	next := request.Clone(request.Context())
	next.Header = request.Header.Clone()
	if strings.EqualFold(next.URL.Scheme, t.origin.Scheme) && strings.EqualFold(next.URL.Host, t.origin.Host) {
		for key, value := range t.headers {
			next.Header.Set(key, value)
		}
	} else {
		for _, key := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Mcp-Session-Id"} {
			next.Header.Del(key)
		}
	}
	if slot, ok := request.Context().Value(resultKey{}).(*resultSlot); ok && request.GetBody != nil {
		body, err := request.GetBody()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(body)
		_ = body.Close()
		if err != nil {
			return nil, err
		}
		slot.sent(data)
	}
	// POST bodies cannot be replayed after an ambiguous network failure.
	next.GetBody = nil
	response, err := directHTTP.RoundTrip(next)
	if err == nil {
		if slot, ok := request.Context().Value(resultKey{}).(*resultSlot); ok && (response.StatusCode >= 200 && response.StatusCode < 300 || response.StatusCode >= 400) {
			response.Body = observeBody(response.Body, response.Header.Get("Content-Type"), slot, response.StatusCode < 300)
		}
	}
	return response, err
}
func httpClient(config Config) (*http.Client, error) {
	parsed, err := url.Parse(strings.TrimSpace(config.URL))
	if err != nil {
		return nil, errors.New("Invalid HTTP MCP URL")
	}
	return &http.Client{Transport: headersTransport{parsed, config.Headers}}, nil
}
func childCommand(config Config) (*exec.Cmd, error) {
	environment := map[string]string{}
	for _, entry := range os.Environ() {
		key, value, ok := strings.Cut(entry, "=")
		if ok && slices.Contains([]string{"HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"}, key) && !strings.HasPrefix(value, "()") {
			environment[key] = value
		}
	}
	for key, value := range config.Env {
		environment[key] = value
	}
	path := config.Command
	if !strings.ContainsAny(path, "/\\") {
		path = ""
		for _, directory := range filepath.SplitList(environment["PATH"]) {
			if directory == "" {
				directory = "."
			}
			candidate := filepath.Join(directory, config.Command)
			info, err := storage.Stat(candidate)
			if err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
				absolute, err := filepath.Abs(candidate)
				if err != nil {
					return nil, err
				}
				path = absolute
				break
			}
		}
		if path == "" {
			return nil, fmt.Errorf("MCP server %q command is unavailable", config.Name)
		}
	}
	command := exec.Command(path, config.Args...)
	command.Env = []string{}
	for key, value := range environment {
		command.Env = append(command.Env, key+"="+value)
	}
	command.Stderr = io.Discard
	command.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	return command, nil
}
func dial(ctx context.Context, config Config) (*mcp.ClientSession, *Handle, error) {
	kind := config.Transport
	if kind == "" {
		if config.URL != "" {
			kind = "http"
		} else {
			kind = "stdio"
		}
	}
	if kind == "http-adapter" {
		handle, err := adapterConnect(ctx, config)
		return nil, handle, err
	}
	var transport mcp.Transport
	if kind == "http" {
		normalized, err := endpoint(config.URL)
		if err != nil {
			return nil, nil, err
		}
		client, err := httpClient(config)
		if err != nil {
			return nil, nil, err
		}
		transport = &mcp.StreamableClientTransport{Endpoint: normalized, HTTPClient: client, MaxRetries: 2, MaxEventSize: -1}
	} else {
		kind = "stdio"
		if config.Command == "" {
			return nil, nil, fmt.Errorf("MCP server %q has no command", config.Name)
		}
		command, err := childCommand(config)
		if err != nil {
			return nil, nil, err
		}
		transport = commandTransport{command}
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "clara", Version: "0.1.0"}, &mcp.ClientOptions{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Capabilities: &mcp.ClientCapabilities{}, MultiRoundTrip: &mcp.MultiRoundTripOptions{Disabled: true}})
	connectCtx, connectCancel := context.WithTimeout(ctx, time.Minute)
	session, err := client.Connect(connectCtx, transport, &mcp.ClientSessionOptions{ProtocolVersion: "2025-11-25"})
	connectCancel()
	if err != nil {
		if kind == "http" && len(config.Headers) == 0 {
			handle, err := adapterConnect(ctx, config)
			return nil, handle, err
		}
		return nil, nil, err
	}
	listCtx, listCancel := context.WithTimeout(ctx, time.Minute)
	listed, err := session.ListTools(listCtx, nil)
	listCancel()
	if err != nil {
		_ = session.Close()
		if kind == "http" && len(config.Headers) == 0 {
			handle, err := adapterConnect(ctx, config)
			return nil, handle, err
		}
		return nil, nil, err
	}
	handle := &Handle{Name: config.Name, Title: config.Title, Description: config.Description, Transport: kind, Instructions: session.InitializeResult().Instructions, Tools: []Tool{}}
	for _, tool := range listed.Tools {
		var description *string
		if tool.Description != "" {
			value := tool.Description
			description = &value
		}
		handle.Tools = append(handle.Tools, Tool{Name: tool.Name, Description: description, InputSchema: tool.InputSchema})
	}
	return session, handle, nil
}
func adapterRequest(ctx context.Context, config Config, path string, body []byte) ([]byte, int, error) {
	base, err := endpoint(config.URL)
	if err != nil {
		return nil, 0, err
	}
	target, _ := url.Parse(base)
	relative, _ := url.Parse(path)
	target = target.ResolveReference(relative)
	method := http.MethodGet
	var reader io.Reader
	if body != nil {
		method = http.MethodPost
		reader = strings.NewReader(string(body))
	}
	request, err := http.NewRequestWithContext(ctx, method, target.String(), reader)
	if err != nil {
		return nil, 0, err
	}
	if body != nil {
		request.Header.Set("content-type", "application/json")
	}
	client, err := httpClient(config)
	if err != nil {
		return nil, 0, err
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	return data, response.StatusCode, err
}
func adapterConnect(ctx context.Context, config Config) (*Handle, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	data, status, err := adapterRequest(ctx, config, "/tools", nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("HTTP MCP server %q returned %d from /tools", config.Name, status)
	}
	payload, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	handle := &Handle{Name: config.Name, Title: config.Title, Description: config.Description, Transport: "http-adapter", Tools: []Tool{}}
	for _, value := range array(object(payload).Get("tools")) {
		entry := object(value)
		name, _ := entry.Get("name").(string)
		if name == "" {
			continue
		}
		tool := Tool{Name: name, InputSchema: entry.Get("inputSchema")}
		if description, ok := entry.Get("description").(string); ok {
			tool.Description = &description
		}
		if tool.InputSchema == nil {
			tool.InputSchema = j.New()
		}
		handle.Tools = append(handle.Tools, tool)
	}
	return handle, nil
}
func invoke(ctx context.Context, config Config, session *mcp.ClientSession, name string, args json.RawMessage) (json.RawMessage, error) {
	if session != nil {
		slot := &resultSlot{}
		params := &mcp.CallToolParams{Name: name, Arguments: args}
		if key, _ := ctx.Value(invocationKey{}).(string); key != "" && config.Name == "songya" {
			params.Meta = mcp.Meta{"songya/request-key": key}
		}
		value, err := session.CallTool(context.WithValue(ctx, resultKey{}, slot), params)
		// A received result is authoritative even when typed SDK decoding is
		// stricter than our existing content handling (for example base64 padding).
		if raw := slot.result(); raw != nil {
			return raw, nil
		}
		if err != nil {
			if slot.rejected() {
				return nil, &remoteFailure{err}
			}
			return nil, err
		}
		return json.Marshal(value)
	}
	body, err := json.Marshal(struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}{name, args})
	if err != nil {
		return nil, err
	}
	data, status, err := adapterRequest(ctx, config, "/call", body)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return json.Marshal(map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": string(data)}}})
	}
	if json.Valid(data) {
		return data, nil
	}
	return json.Marshal(map[string]any{"content": []any{map[string]any{"type": "text", "text": string(data)}}})
}
