package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

type Result struct {
	StructuredContent any      `json:"structuredContent,omitempty"`
	Text              string   `json:"text"`
	IsError           bool     `json:"isError"`
	Images            []string `json:"images"`
	TextParts         []string `json:"textParts,omitempty"`
	Fallback          *string  `json:"fallback,omitempty"`
}

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func array(v any) []any      { a, _ := v.([]any); return a }
func rawText(o *j.Object) string {
	parts := array(o.Get("content"))
	text := []string{}
	for _, value := range parts {
		part := object(value)
		if value := part.Get("text"); part.Get("type") == "text" && value != nil && value != "" && value != false && value != float64(0) {
			text = append(text, j.String(value))
		}
	}
	if o.Has("structuredContent") {
		text = append(text, string(j.Pretty(o.Get("structuredContent"))))
	}
	if joined := strings.Join(text, "\n"); joined != "" {
		return joined
	}
	other := []any{}
	for _, value := range parts {
		if object(value).Get("type") != "image" {
			other = append(other, value)
		}
	}
	if len(other) > 0 {
		return string(j.Pretty(other))
	}
	return ""
}
func project(data json.RawMessage) Result {
	value, _ := j.Decode(data)
	o := object(value)
	result := Result{StructuredContent: o.Get("structuredContent"), Text: rawText(o), IsError: o.Get("isError") == true, Images: []string{}}
	for _, v := range array(o.Get("content")) {
		part := object(v)
		if text, ok := part.Get("text").(string); ok && part.Get("type") == "text" {
			result.TextParts = append(result.TextParts, text)
		}
	}
	if !result.IsError {
		for _, v := range array(o.Get("content")) {
			part := object(v)
			if part.Get("type") == "image" {
				if text, ok := part.Get("data").(string); ok {
					result.Images = append(result.Images, text)
				}
			}
		}
	}
	return result
}

var foundURL = regexp.MustCompile(`(?i)\bURL:[\s\p{Z}\v\x{feff}]*https?://`)
var searchFailure = regexp.MustCompile(`(?i)\b429\b|rate[\s\p{Z}\v\x{feff}]*limit|too many requests|blocked|captcha|forbidden|timed out|unavailable|no results found`)

func needsSearchFallback(result Result) bool {
	if result.IsError {
		return true
	}
	units := 0
	for _, r := range result.Text {
		units++
		if r > 0xffff {
			units++
		}
		if units > 1000 {
			return false
		}
	}
	return !foundURL.MatchString(result.Text) && searchFailure.MatchString(result.Text)
}
func Search(ctx context.Context, base, cause string, args json.RawMessage) (Result, error) {
	fail := func(message string) error {
		return fmt.Errorf("SearXNG failed (%s); browser-search %s", cause, message)
	}
	parsed, err := url.Parse(strings.TrimSpace(base))
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return Result{}, fail("config failed (browserSearchBaseUrl must be an http(s) URL)")
	}
	value, _ := j.Decode(args)
	input := object(value)
	query := input.Get("query")
	if query == nil {
		query = input.Get("q")
	}
	text, ok := query.(string)
	if !ok || j.Trim(text) == "" {
		return Result{}, errors.New("searxng_web_search requires a query for browser-search fallback")
	}
	count := input.Get("limit")
	if count == nil {
		count = input.Get("count")
	}
	if count == nil {
		count = input.Get("num_results")
	}
	limit := float64(10)
	switch count.(type) {
	case string, float64:
		if n, ok := j.Number(count).(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
			limit = n
		}
	}
	limit = math.Max(1, math.Min(20, math.Floor(limit)))
	body := j.Encode(j.New("query", j.Trim(text), "limit", limit))
	path := parsed.ResolveReference(&url.URL{Path: "/search"})
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, path.String(), strings.NewReader(string(body)))
	if err != nil {
		return Result{}, err
	}
	request.Header.Set("content-type", "application/json")
	response, err := (&http.Client{Transport: directHTTP}).Do(request)
	if err != nil {
		return Result{}, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return Result{}, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message := string(data)
		if message == "" {
			message = http.StatusText(response.StatusCode)
		}
		return Result{}, fail("fallback failed (" + message + ")")
	}
	if j.Trim(string(data)) == "" {
		return Result{}, fail("fallback returned no results")
	}
	return Result{Text: string(data), Images: []string{}}, nil
}
