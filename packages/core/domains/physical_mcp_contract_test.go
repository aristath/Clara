package domains

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// The predecessor leaf tests mocked the Node pool after its native boundary.
// Exercise the same receipts against the actual retained pool and local peer.
func TestPhysicalMCPConnectUsesOriginalGenerationUntilAcknowledgement(t *testing.T) {
	var mu sync.Mutex
	requests := []any{}
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/tools" {
			_, _ = w.Write(j.Encode(j.New("tools", []any{j.New("name", "raw read", "inputSchema", j.New("type", "object"))})))
			return
		}
		body, _ := io.ReadAll(r.Body)
		value, err := j.Decode(body)
		if r.URL.Path != "/call" || err != nil {
			t.Error("unexpected MCP request", r.URL.Path, err)
			w.WriteHeader(400)
			return
		}
		mu.Lock()
		requests = append(requests, value)
		mu.Unlock()
		_, _ = w.Write(j.Encode(j.New("content", []any{j.New("type", "text", "text", "Pinned generation")})))
	}))
	t.Cleanup(peer.Close)
	provider := nativeMCPContractProvider(t, nil)
	provider.effect = nil // Selected generations never rediscover application configuration.
	configs := []any{j.New("name", "fixture", "transport", "http-adapter", "url", peer.URL)}
	for _, request := range []*j.Object{
		j.New("op", "acquire", "id", "original-client", "configs", configs),
		j.New("op", "initial", "id", "original-client"),
	} {
		reply, err := physicalMCPQuery(t.Context(), provider.mcp, request)
		if err != nil || reply.Has("error") {
			t.Fatal("original MCP discovery failed", err, string(j.Encode(reply)))
		}
	}
	snapshot, err := physicalMCPQuery(t.Context(), provider.mcp, j.New("op", "snapshot", "id", "original-client"))
	if err != nil {
		t.Fatal(err)
	}
	handle := objectValue(values(objectValue(snapshot.Get("value")).Get("handles"))[0])
	selected := j.New("serverName", "fixture", "rawToolName", "raw read", "handle", handle.Copy().Merge(j.New("id", "previous-handle")))
	connect := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-connect", "selectedMcp", selected))
	if connect.Has("failure") || !j.DeepEqual(connect.Get("value"), handle) || len(provider.mcp.Pool.State().Leases) != 2 {
		t.Fatal("selected handle or accepted lease changed", string(j.Encode(connect)))
	}
	// Removing the configuration and its client must not retire the lease held
	// by this accepted physical connection or silently select another generation.
	for _, request := range []*j.Object{
		j.New("op", "reconcile", "configs", []any{}),
		j.New("op", "release", "id", "original-client"),
	} {
		if _, err := physicalMCPQuery(t.Context(), provider.mcp, request); err != nil {
			t.Fatal(err)
		}
	}
	if len(provider.mcp.Pool.State().Leases) != 1 {
		t.Fatal("accepted connection did not keep exactly its own lease")
	}
	called := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-call", "selectedMcp", selected, "args", j.New("count", 3)))
	if called.Has("failure") || objectValue(called.Get("value")).Get("text") != "Pinned generation" {
		t.Fatal("call lost the original generation", string(j.Encode(called)))
	}
	mu.Lock()
	defer mu.Unlock()
	if !j.DeepEqual(requests, []any{j.New("name", "raw read", "arguments", j.New("count", 3))}) {
		t.Fatal("observation replay repeated or changed the accepted raw call", string(j.Encode(requests)))
	}
}

func TestPhysicalMCPDiscoveryAndMissingSelectedSourceKeepTheirOwnLeases(t *testing.T) {
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/tools" {
			t.Error("discovery called a provider action", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(j.Encode(j.New("tools", []any{j.New("name", "raw read", "inputSchema", j.New())})))
	}))
	t.Cleanup(peer.Close)
	configs := []any{
		j.New("name", "first source", "transport", "http-adapter", "url", peer.URL),
		j.New("name", "second", "transport", "http-adapter", "url", peer.URL),
	}
	provider := nativeMCPContractProvider(t, configs)
	discovered := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-connect", "name", "mcp__second__read"))
	handles := values(objectValue(discovered.Get("value")).Get("handles"))
	if discovered.Has("failure") || len(handles) != 2 || objectValue(handles[0]).Get("name") != "first source" || objectValue(handles[1]).Get("name") != "second" {
		t.Fatal("discovery lost raw handles or changed configured order", string(j.Encode(discovered)))
	}
	missing := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-connect", "selectedMcp", j.New("serverName", "missing", "handle", handles[0])))
	if missing.Has("failure") || missing.Get("value") != nil || len(provider.mcp.Pool.State().Leases) != 2 {
		t.Fatal("missing selected source borrowed an unrelated tool or released its receipt early", string(j.Encode(missing)))
	}
}

func TestPhysicalMCPOutcomePreservesExactPredecessorRawResultAndTimeoutFacts(t *testing.T) {
	raw := j.New("text", "Original raw output", "images", []any{"original-image-bytes"}, "isError", false, "structuredContent", j.New("value", 7))
	if result := physicalMCPOutcome(j.New("value", raw), nil); !j.DeepEqual(result, j.New("value", raw)) {
		t.Fatal("raw MCP result was reshaped", string(j.Encode(result)))
	}
	failed := physicalMCPOutcome(j.New("error", "Original transport timeout", "timeout", true, "outcomeUnknown", true, "reason", "timeout"), nil)
	expected := j.New("failure", j.New("message", "Original transport timeout", "storage", false, "timeout", true, "outcomeUnknown", true, "reason", "timeout"))
	if !j.DeepEqual(failed, expected) {
		t.Fatal("native timeout or uncertain-outcome facts changed", string(j.Encode(failed)))
	}
}

func TestPhysicalMCPCallCarriesOriginalInvocationToSongya(t *testing.T) {
	var calls atomic.Int32
	backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-songya", Version: "1"}, nil)
	backend.AddTool(&sdk.Tool{Name: "read", InputSchema: map[string]any{"type": "object"}}, func(_ context.Context, request *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		calls.Add(1)
		if request.Params.Meta["songya/request-key"] != "original-run:original-call" || string(request.Params.Arguments) != `{"count":3}` {
			t.Error("original invocation identity or arguments changed", request.Params)
		}
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: "Original raw output"}}}, nil
	})
	peer := httptest.NewServer(sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil))
	t.Cleanup(peer.Close)
	provider := nativeMCPContractProvider(t, []any{j.New("name", "songya", "transport", "http", "url", peer.URL)})
	discovered := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-connect", "name", "mcp__songya__read"))
	handles := values(objectValue(discovered.Get("value")).Get("handles"))
	if discovered.Has("failure") || len(handles) != 1 {
		t.Fatal("controlled Songya discovery failed", string(j.Encode(discovered)))
	}
	reply := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-call", "selectedMcp", j.New("serverName", "songya", "rawToolName", "read", "handle", handles[0]), "args", j.New("count", 3)))
	if reply.Has("failure") || objectValue(reply.Get("value")).Get("text") != "Original raw output" || calls.Load() != 1 {
		t.Fatal("raw result or invocation replay changed", string(j.Encode(reply)), calls.Load())
	}
}

func TestPhysicalMCPSearchUsesPreparedFallbackAndRetainsRawResponse(t *testing.T) {
	var calls atomic.Int32
	var rejected atomic.Bool
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		value, err := j.Decode(body)
		if r.URL.Path != "/search" || r.Method != "POST" || err != nil || !j.DeepEqual(value, j.New("query", "onions", "limit", 10)) {
			t.Error("prepared search request changed", r.Method, r.URL.Path, string(body), err)
		}
		calls.Add(1)
		if rejected.Load() {
			w.WriteHeader(503)
			_, _ = w.Write([]byte("Controlled rejection"))
			return
		}
		_, _ = w.Write([]byte("Search result"))
	}))
	t.Cleanup(peer.Close)
	provider := nativeMCPContractProvider(t, nil)
	reply := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-search", "args", j.New("query", "onions"), "cause", "provider unavailable", "baseURL", peer.URL))
	if reply.Has("failure") || !j.DeepEqual(reply.Get("value"), j.New("text", "Search result", "images", []any{}, "isError", false)) || calls.Load() != 1 {
		t.Fatal("search result changed or observation replay repeated the request", string(j.Encode(reply)), calls.Load())
	}
	rejected.Store(true)
	failed := nativeMCPContractReceipt(t, provider, j.New("kind", "mcp-search", "args", j.New("query", "onions"), "cause", "provider unavailable", "baseURL", peer.URL))
	if objectValue(failed.Get("failure")).Get("message") != "SearXNG failed (provider unavailable); browser-search fallback failed (Controlled rejection)" || calls.Load() != 2 {
		t.Fatal("fallback lost its original cause or repeated a rejected request", string(j.Encode(failed)), calls.Load())
	}
}

func nativeMCPContractProvider(t *testing.T, configs []any) *ExecutionProvider {
	t.Helper()
	provider := NewExecutionProvider(t.TempDir(), func(_ context.Context, action, user string, _ any) (any, error) {
		if action != "executionSettings" || user != "user-1" {
			t.Errorf("unexpected legacy callback: %s / %s", action, user)
		}
		return j.New("mcpServers", configs), nil
	})
	t.Cleanup(func() {
		if len(provider.mcp.Pool.State().Leases) != 0 {
			t.Error("acknowledged physical connection leaked its MCP lease")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
			provider.mcp.Pool.Shutdown()
		}
	})
	return provider
}

func nativeMCPContractReceipt(t *testing.T, provider *ExecutionProvider, effect *j.Object) *j.Object {
	t.Helper()
	input := physicalTestInput(stringValue(effect.Get("kind")))
	input.Set("effect", effect)
	objectValue(input.Get("job")).Merge(j.New("callId", "original-call", "owner", j.New("userId", "user-1", "runId", "original-run")))
	id := uuid()
	start := j.New("command", "start", "id", id, "input", input)
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
		t.Fatal(err)
	}
	reply := waitNativePhysicalReceipt(t, provider, id)
	t.Cleanup(func() {
		if _, err := provider.Call(context.Background(), "jobProvider", "user-1", j.New("command", "ack", "id", id, "receipt", reply.Get("receipt"))); err != nil {
			t.Error(err)
		}
	})
	if replay, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(replay, reply) {
		t.Fatal("physical MCP replay lost its original receipt", err, string(j.Encode(replay)))
	}
	return reply
}
