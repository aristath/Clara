package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	storage "github.com/aristath/go-storage"

	j "github.com/aristath/go-storage/jsonvalue"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func memoryRequest(t *testing.T, h *Handler, method, path, user string, input any) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	if !h.Serve(w, httptest.NewRequest(method, path, bytes.NewReader(j.Encode(input))), user, false) {
		t.Fatal("Native memory/context route fell through to Node", method, path)
	}
	return w
}

func TestMemoryHTTPUsesRetainedNativeMCPAndPreservesOriginalWriteIdentity(t *testing.T) {
	h, provider := nativeAutomationFixture(t)
	var calls atomic.Int32
	backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-songya", Version: "1"}, nil)
	backend.AddTool(&sdk.Tool{Name: "save_memory", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"user": map[string]any{"type": "string"}, "type_user": map[string]any{"type": "string"}, "id": map[string]any{"type": "string"}, "text": map[string]any{"type": "string"}}}}, func(_ context.Context, request *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		calls.Add(1)
		args, err := j.Decode(request.Params.Arguments)
		if err != nil || objectValue(args).Get("type_user") != "user-1" || objectValue(args).Get("user") != "clara" {
			t.Error("Write lost caller classification or explicit record owner", err)
		}
		if request.Params.Meta["songya/request-key"] != "original-browser-key" {
			t.Error("Migration changed the original provider idempotency key")
		}
		return &sdk.CallToolResult{StructuredContent: map[string]any{"data": map[string]any{"id": "m_original", "body": "Exact α🐾"}}, Content: []sdk.Content{&sdk.TextContent{Text: "Display-only text differs from structured output"}}}, nil
	})
	endpoint := httptest.NewServer(sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil))
	defer func() {
		endpoint.CloseClientConnections()
		endpoint.Close()
	}()
	if reply := h.setting("user-1", "save-device", j.New("mcpServers", []any{j.New("name", "songya", "transport", "http", "url", endpoint.URL)})); reply.Has("error") {
		t.Fatal(reply)
	}
	r := httptest.NewRequest("POST", "/api/memory/memories", strings.NewReader(`{"text":"Exact α🐾","user":"clara","type_user":"user-2"}`))
	r.Header.Set("Idempotency-Key", "original-browser-key")
	w := httptest.NewRecorder()
	h.Serve(w, r, "user-1", false)
	if w.Code != 201 || !strings.Contains(w.Body.String(), "m_original") || strings.Contains(w.Body.String(), "Display-only") || calls.Load() != 1 {
		t.Fatal("Native memory write changed its result", w.Code, w.Body.String(), calls.Load())
	}
	state, err := provider.Call(t.Context(), "domainObservations", "user-1", nil)
	if err != nil || len(values(objectValue(state).Get("active"))) != 0 {
		t.Fatal("Completed write left an unsettled frame", err)
	}
	if len(provider.mcp.Pool.State().Leases) != 0 {
		t.Fatal("Completed memory write retained its temporary connection lease")
	}
}

func TestSessionContextHTTPProtectsSavedAndPreviewedPromptsAndReadOnlyPreparation(t *testing.T) {
	h, provider := nativeAutomationFixture(t)
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "conversationContext" || action == "conversationVoice" {
			return nil, nil
		}
		return provider.Call(ctx, action, user, args)
	}
	var completions atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/token-count":
			jsonResponse(w, 200, j.New("tokens", 1000, "contextWindow", 200000))
		case "/api/models":
			jsonResponse(w, 200, []any{j.New("id", "controlled", "context", 200000)})
		case "/api/aliases":
			jsonResponse(w, 200, []any{})
		default:
			completions.Add(1)
			http.Error(w, "Inspection must not generate a completion", 500)
		}
	}))
	defer model.Close()
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Private instructions{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", model.URL+"/v1", "defaultModel", "controlled", "contextSize", 200000, "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
		t.Fatal(reply)
	}
	seedThinkingChat(t, h, "user-1", "chat", j.New(), 1000)
	path := "/api/sessions/chat/context"
	read := func(method, suffix, user string) *httptest.ResponseRecorder {
		return memoryRequest(t, h, method, path+suffix, user, nil)
	}
	if w := read("GET", "", "user-1"); w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || w.Body.String() != `{"snapshot":null}` {
		t.Fatal("Unsent context inspection changed", w.Code, w.Body.String())
	}
	snapshot := j.New("source", "sent", "request", j.New("model", "controlled", "messages", []any{j.New("role", "system", "content", "Saved private prompt")}))
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat")
	if _, err := h.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "save", "snapshot", snapshot))); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		suffix, user string
		status       int
	}{
		{"", "user-1", 200}, {"?temperature=", "user-1", 200}, {"?temperature=0x1", "user-1", 200}, {"", "user-2", 404}, {"?source=bad", "user-1", 400}, {"?temperature=no", "user-1", 400},
		{"?source=preview&temperature=-1", "user-1", 400}, {"?count=only", "user-1", 400},
	} {
		if w := read("GET", test.suffix, test.user); w.Code != test.status {
			t.Fatal("Context selector/profile guard changed", test, w.Code, w.Body.String())
		}
	}
	if w := read("GET", "", "user-1"); !strings.Contains(w.Body.String(), "Saved private prompt") {
		t.Fatal("Saved request missing", w.Body.String())
	}
	if w := read("GET", "?source=preview&temperature=0.7", "user-1"); w.Code != 200 || !strings.Contains(w.Body.String(), `"temperature":0.7`) || !strings.Contains(w.Body.String(), "Private instructions") {
		t.Fatal("Native preview changed", w.Code, w.Body.String())
	}
	if w := read("GET", "?source=preview&count=only", "user-1"); w.Code != 200 || !strings.Contains(w.Body.String(), `"tokens":1000`) || strings.Contains(w.Body.String(), "Private instructions") || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("Count-only inspection leaked a prompt or lost measurement", w.Code, w.Body.String())
	}
	if w := read("POST", "", "user-1"); w.Code != 200 || w.Body.String() != `{"ok":true}` {
		t.Fatal("Recall preparation returned private context", w.Code, w.Body.String())
	}
	// A browser can disconnect after preparation while cleanup observation fails.
	// The original native invocation must still retire its frame and lease.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	originalEffect := h.effect
	var lostCleanup atomic.Bool
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" && strings.HasPrefix(stringValue(objectValue(args).Get("settled")), "context-http:") && lostCleanup.CompareAndSwap(false, true) {
			cancel()
			return nil, errors.New("Controlled lost context cleanup reply")
		}
		return originalEffect(ctx, action, user, args)
	}
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", path+"?source=preview", nil).WithContext(ctx), "user-1", false)
	h.effect = originalEffect
	state, err := provider.Call(t.Context(), "domainObservations", "user-1", nil)
	if w.Code != 200 || !lostCleanup.Load() || err != nil || len(values(objectValue(state).Get("active"))) != 0 || len(provider.mcp.Pool.State().Leases) != 0 {
		t.Fatal("Disconnected context observation abandoned cleanup", w.Code, err, state)
	}
	if w := memoryRequest(t, h, "POST", "/api/sessions/chat/privacy", "user-1", j.New("password", "password")); w.Code != 200 {
		t.Fatal("Could not protect the current session", w.Code, w.Body.String())
	}
	for _, method := range []string{"GET", "POST"} {
		for _, suffix := range []string{"", "?source=preview", "?source=preview&count=only"} {
			if w := read(method, suffix, "user-1"); w.Code != 423 {
				t.Fatal("Locked context exposed", method, suffix, w.Code, w.Body.String())
			}
		}
	}
	if w := memoryRequest(t, h, "POST", "/api/sessions/chat/unlock", "user-1", j.New("password", "password")); w.Code != 200 {
		t.Fatal("Unlock failed", w.Code, w.Body.String())
	}
	if w := read("GET", "", "user-1"); w.Code != 200 {
		t.Fatal("Unlock did not restore context inspection", w.Code)
	}
	if w := memoryRequest(t, h, "GET", "/api/sessions/system_notifications/context", "user-1", nil); w.Code != 404 {
		t.Fatal("System-only context exposed", w.Code)
	}
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("{{UNKNOWN_PLACEHOLDER}}"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := read("GET", "?source=preview", "user-1"); w.Code != 503 {
		t.Fatal("Invalid context template lost its repair status", w.Code, w.Body.String())
	}
	if completions.Load() != 0 {
		t.Fatal("Read-only context operations generated model work")
	}
}

func TestMemoryWriteRetainsAcceptedResultWhenCleanupReplyIsLost(t *testing.T) {
	h, provider := nativeAutomationFixture(t)
	var calls atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/tools" {
			jsonResponse(w, 200, j.New("tools", []any{j.New("name", "save_memory", "inputSchema", j.New("type", "object"))}))
			return
		}
		if r.URL.Path != "/call" {
			t.Error("Unexpected memory provider request", r.URL.Path)
		}
		calls.Add(1)
		jsonResponse(w, 200, j.New("structuredContent", j.New("saved", true), "content", []any{j.New("type", "text", "text", "Saved")}))
	}))
	defer endpoint.Close()
	if reply := h.setting("user-1", "save-device", j.New("mcpServers", []any{j.New("name", "songya", "transport", "http-adapter", "url", endpoint.URL)})); reply.Has("error") {
		t.Fatal(reply)
	}
	var lost atomic.Bool
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" && objectValue(args).Get("settled") == "original-cleanup" && lost.CompareAndSwap(false, true) {
			return nil, errors.New("Controlled lost cleanup observation")
		}
		return provider.Call(ctx, action, user, args)
	}
	input := j.New("domain", "memory-write", "user", "user-1", "callId", "original-cleanup", "args", j.New("text", "Accepted once"), "callKey", "original-key", "public", true)
	ctx := WithConsumer(t.Context(), storage.WriterIdentity(os.Getpid()))
	first := h.privateRequest(ctx, input)
	if !first.Has("error") || first.Get("next") == nil || !lost.Load() {
		t.Fatal("Cleanup loss was not retained", first)
	}
	// A caller only knows its original request after losing a reply. Its replay
	// must use the owner's saved outcome after the physical receipt was retired.
	recovered := h.privateRequest(ctx, input)
	if recovered.Has("error") || objectValue(recovered.Get("result")).Get("saved") != true || calls.Load() != 1 {
		t.Fatal("Cleanup repair repeated the accepted memory write", recovered, calls.Load())
	}
}

func TestMemoryWriteExecutionReplacementPreservesKnownResultsWithoutResubmission(t *testing.T) {
	for _, known := range []bool{false, true} {
		t.Run(map[bool]string{false: "unconfirmed", true: "accepted"}[known], func(t *testing.T) {
			h, provider := nativeAutomationFixture(t)
			input := j.New("domain", "memory-write", "user", "user-1", "callId", "original-write", "executionHost", "retired-owner", "args", j.New("text", "Original"), "public", true)
			if known {
				input.Set("outcome", j.New("result", j.New("saved", true)))
			}
			reply := h.memoryWrite(t.Context(), input)
			if reply.Get("next") != nil || known && objectValue(reply.Get("result")).Get("saved") != true || !known && !strings.Contains(stringValue(reply.Get("error")), "unconfirmed") {
				t.Fatal("Replacement lost the known outcome or repeated an uncertain invocation", reply)
			}
			state, err := provider.Call(t.Context(), "domainObservations", "user-1", nil)
			if err != nil || len(values(objectValue(state).Get("active"))) != 0 {
				t.Fatal("Replacement left the terminal write retained", err)
			}
			state, err = provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "list"))
			if err != nil || len(values(objectValue(state).Get("calls"))) != 0 {
				t.Fatal("Replacement resubmitted an original write", err)
			}
		})
	}
}
