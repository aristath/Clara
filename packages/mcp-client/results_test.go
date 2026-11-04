package mcpclient

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestStructuredResultsSurviveTextSummaries(t *testing.T) {
	for _, failed := range []bool{false, true} {
		data := json.RawMessage(fmt.Sprintf(`{"isError":%t,"content":[{"type":"text","text":"summary"}],"structuredContent":{"status":"pending","key":"capture-123","next":8}}`, failed))
		result := project(data)
		if result.IsError != failed || !strings.HasPrefix(result.Text, "summary\n") || !strings.Contains(result.Text, `"key": "capture-123"`) || !strings.Contains(result.Text, `"next": 8`) {
			t.Fatalf("Structured receipt lost: %+v", result)
		}
	}
}

func TestSearchFallbackClassification(t *testing.T) {
	for _, test := range []struct {
		text          string
		isError, want bool
	}{
		{"429 rate limit", false, true}, {"No results found", false, true}, {"URL: https://fixture.test/result\nNo results found", false, false},
		{"rate\u00a0limit", false, true}, {"URL:\u00a0https://fixture.test/result\nNo results found", false, false},
		{strings.Repeat("a", 1001) + "blocked", false, false}, {strings.Repeat("🐶", 500) + "blocked", false, false}, {strings.Repeat("a", 1001), true, true},
	} {
		if got := needsSearchFallback(Result{Text: test.text, IsError: test.isError}); got != test.want {
			t.Fatalf("Wrong fallback decision for %q: %v", test.text, got)
		}
	}
}
func TestBrowserSearchAliasesAndExistingLimits(t *testing.T) {
	for _, test := range []struct {
		args  string
		limit float64
	}{
		{`{"query":" coffee ","limit":"3.9"}`, 3}, {`{"q":" coffee ","count":"0"}`, 1}, {`{"q":" coffee ","num_results":100}`, 20}, {`{"query":" coffee ","limit":"invalid"}`, 10},
	} {
		t.Run(test.args, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.URL.Path != "/search" || r.Header.Get("Authorization") != "" {
					t.Error("Browser search changed method, path or credentials")
				}
				var body struct {
					Query string  `json:"query"`
					Limit float64 `json:"limit"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Query != "coffee" || body.Limit != test.limit {
					t.Errorf("Wrong request: %+v %v", body, err)
				}
				fmt.Fprint(w, "Browser result")
			}))
			defer server.Close()
			result, err := Search(context.Background(), server.URL, "429", json.RawMessage(test.args))
			if err != nil || result.Text != "Browser result" {
				t.Fatal(result, err)
			}
		})
	}
}
func TestSearchFallbackRemainsAvailableWhileMCPReconnects(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "Offline", 503) }))
	defer server.Close()
	pool := NewPool(context.Background())
	defer pool.Shutdown()
	pool.Acquire("lease", []Config{{Name: "fixture", Transport: "http-adapter", URL: server.URL}})
	pool.Initial(context.Background(), "lease")
	id := pool.State().Current["fixture"]
	result, err := pool.Call(context.Background(), id, "searxng_web_search", json.RawMessage(`{"query":"coffee"}`))
	if err != nil || result.Fallback == nil {
		t.Fatalf("Reconnecting MCP blocked its read-only fallback: %+v %v", result, err)
	}
}
