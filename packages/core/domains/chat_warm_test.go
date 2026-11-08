package domains

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func nativeContextReadFixture(t *testing.T, effect func(context.Context, string, string, any) (any, error), tokenizer ...http.HandlerFunc) (*Handler, *j.Object, *atomic.Int32) {
	t.Helper()
	completions := &atomic.Int32{}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/token-count":
			if len(tokenizer) > 0 {
				tokenizer[0](w, r)
			} else {
				http.Error(w, "Tokenizer unavailable", 503)
			}
		case "/api/models":
			jsonResponse(w, 200, []any{j.New("id", "preview-model", "context", float64(200000))})
		case "/api/aliases":
			jsonResponse(w, 200, []any{})
		case "/api/recall":
			input, _ := body(r)
			results := []any{}
			for range values(input.Get("messages")) {
				results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", false,
					"items", []any{j.New("id", "preview-memory", "content", "A source-bound recollection", "score", 0.9)}))
			}
			jsonResponse(w, 200, j.New("results", results))
		default:
			completions.Add(1)
			http.Error(w, "read-only context must not generate a reply", 500)
		}
	}))
	t.Cleanup(provider.Close)
	h := settingsApplication(t, effect)
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Shared rendered system context {{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	settings := j.New("llmBaseUrl", provider.URL+"/v1", "defaultModel", "preview-model", "contextSize", float64(200000), "songyaBaseUrl", provider.URL, "reasoningLevels", []any{"off", "low"}, "defaultReasoningEffort", "off", "mcpServers", []any{}, "memoryContext", j.New("enabled", true))
	if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Example", "now", float64(1000))
	for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "First selected source", "requestId", "first"), j.New("command", "append", "role", "assistant", "content", "Previous answer", "requestId", "second")} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
			t.Fatal(err)
		}
	}
	return h, fields, completions
}

func TestNativeChatCountMeasuresPreparedRequestAndKeepsPreviewOnTokenizerFailure(t *testing.T) {
	var calls atomic.Int32
	var submitted *j.Object
	h, fields, completions := nativeContextReadFixture(t, func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" {
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		return nil, nil
	}, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		submitted, _ = body(r)
		switch calls.Load() {
		case 1:
			jsonResponse(w, 200, j.New("tokens", "4321", "model", "physical-model"))
		case 2:
			jsonResponse(w, 503, j.New("error", "Load the selected model to count its context tokens"))
		default:
			jsonResponse(w, 200, j.New("tokens", "broken"))
		}
	})
	path := filepath.Join(stringValue(fields.Get("directory")), "chat.md")
	before, _ := os.ReadFile(path)
	input := j.New("domain", "chat-background", "command", "preview-context", "user", "user-1", "callId", "count",
		"body", j.New("sessionId", "chat", "messages", []any{}, "countTokens", true))
	for index := range 3 {
		reply := h.privateCall(input.Copy().Merge(j.New("callId", "count-"+string(rune('a'+index)))))
		snapshot := objectValue(reply.Get("result"))
		count := objectValue(snapshot.Get("tokenCount"))
		if reply.Has("error") || snapshot.Get("request") == nil || count == nil || count.Get("contextWindow") != float64(200000) {
			t.Fatal("count lost its prepared preview", string(j.Encode(reply)))
		}
		if index == 0 {
			if count.Get("tokens") != float64(4321) || count.Get("model") != "physical-model" || string(j.Encode(submitted)) != string(j.Encode(snapshot.Get("request"))) {
				t.Fatal("token count did not use the exact normalized request", string(j.Encode(reply)), string(j.Encode(submitted)))
			}
		} else if count.Get("tokens") != nil || stringValue(count.Get("error")) == "" {
			t.Fatal("unavailable or invalid count was reported as zero", string(j.Encode(count)))
		}
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) || completions.Load() != 0 || calls.Load() != 3 {
		t.Fatal("counting changed the transcript or generated a reply", completions.Load(), calls.Load())
	}
}

func TestNativeChatPreviewPreservesOrderedSourcesToolsAndCleanupWithoutInference(t *testing.T) {
	var releases atomic.Int32
	var failRelease atomic.Bool
	failRelease.Store(true)
	h, fields, completions := nativeContextReadFixture(t, func(_ context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			if q.Get("operation") == "release" {
				releases.Add(1)
				if failRelease.Load() {
					return nil, errors.New("pool temporarily unavailable")
				}
			}
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		return nil, nil
	})
	path := filepath.Join(stringValue(fields.Get("directory")), "chat.md")
	before, _ := os.ReadFile(path)
	input := j.New("domain", "chat-background", "command", "preview-context", "user", "user-1", "callId", "preview", "body", j.New("sessionId", "chat", "messages", []any{}, "temperature", 0.7))
	reply := h.privateCall(input)
	next := objectValue(reply.Get("next"))
	if next.Get("contextComplete") != true || !strings.Contains(string(j.Encode(next.Get("contextResult"))), "Previous answer") {
		t.Fatal("returned preview was not retained across resource cleanup", string(j.Encode(reply)))
	}
	failRelease.Store(false)
	// A damaged template cannot invalidate the already returned snapshot or
	// cause another preparation while its lease is being repaired.
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("{{UNKNOWN}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	reply = h.privateCall(next)
	snapshot := objectValue(reply.Get("result"))
	request := objectValue(snapshot.Get("request"))
	wire := string(j.Encode(request.Get("messages")))
	if reply.Has("error") || snapshot.Get("source") != "preview" || contextNumber(snapshot.Get("capturedAt")) <= 0 || stringValue(objectValue(snapshot.Get("template")).Get("sha256")) == "" ||
		request.Get("model") != "preview-model" || request.Get("temperature") != 0.7 || request.Get("stream") != true || objectValue(request.Get("chat_template_kwargs")).Get("enable_thinking") != false ||
		!strings.Contains(wire, "Shared rendered system context") || strings.Index(wire, "First selected source") < 0 || strings.Index(wire, "Previous answer") < strings.Index(wire, "First selected source") ||
		strings.Count(wire, "preview-memory") != 1 || !strings.Contains(wire, "A source-bound recollection") ||
		!strings.Contains(string(j.Encode(request.Get("tools"))), "tools_list") || strings.Contains(wire, "messageId") || strings.Contains(wire, "null") || completions.Load() != 0 || releases.Load() != 2 {
		t.Fatal("preview contract changed", string(j.Encode(reply)), completions.Load(), releases.Load())
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("preview changed the canonical transcript")
	}
	failure := h.privateCall(input.Copy().Merge(j.New("callId", "invalid-template")))
	if !strings.Contains(stringValue(failure.Get("error")), "Unknown placeholder") || failure.Has("next") || releases.Load() < 3 {
		t.Fatal("failed preparation did not clean its resources", string(j.Encode(failure)), releases.Load())
	}
}

func TestNativeChatRecallCoalescesAndSurvivesObservationCancellation(t *testing.T) {
	acquired, proceed := make(chan struct{}), make(chan struct{})
	var once sync.Once
	var acquisitions, releases atomic.Int32
	h, fields, completions := nativeContextReadFixture(t, func(_ context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			if q.Get("operation") == "acquire" {
				acquisitions.Add(1)
				once.Do(func() { close(acquired); <-proceed })
			} else if q.Get("operation") == "release" {
				releases.Add(1)
			}
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		return nil, nil
	})
	defer func() {
		select {
		case <-proceed:
		default:
			close(proceed)
		}
	}()
	input := fields.Copy().Merge(j.New("domain", "chat-background", "command", "recall", "user", "user-1", "callId", "warm"))
	ctx, cancel := context.WithCancel(WithConsumer(context.Background(), storage.WriterIdentity(os.Getpid())))
	done := make(chan *j.Object, 1)
	go func() { done <- h.privateRequest(ctx, input) }()
	select {
	case <-acquired:
	case <-time.After(5 * time.Second):
		t.Fatal("native context did not acquire its resource")
	}
	cancel()
	// A second caller joins the active preparation instead of acquiring its
	// own resources. Cancelling that observation leaves the leader running.
	joinedCtx, cancelJoined := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancelJoined()
	joined := h.privateCallContext(joinedCtx, input.Copy().Merge(j.New("callId", "joined")))
	if !strings.Contains(stringValue(joined.Get("error")), "deadline exceeded") || acquisitions.Load() != 1 {
		t.Fatal("second observation started another context preparation", joined, acquisitions.Load())
	}
	stopped := make(chan *j.Object, 1)
	go func() { stopped <- h.privateCall(j.New("domain", "chat-background", "command", "stop-recall")) }()
	select {
	case reply := <-stopped:
		t.Fatal("stop abandoned active recall", reply)
	case <-time.After(20 * time.Millisecond):
	}
	close(proceed)
	for _, result := range []<-chan *j.Object{done, stopped} {
		select {
		case reply := <-result:
			if reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
		case <-time.After(5 * time.Second):
			t.Fatal("native recall did not settle")
		}
	}
	if releases.Load() != 1 || completions.Load() != 0 {
		t.Fatal("coalescing or observation cancellation changed native lifetime", acquisitions.Load(), releases.Load(), completions.Load())
	}
	before := acquisitions.Load()
	if reply := h.privateCall(input.Copy().Merge(j.New("callId", "stopped", "automatic", true))); reply.Has("error") || acquisitions.Load() != before {
		t.Fatal("stopped recall admitted an automatic preparation", reply)
	}
}

func TestNativeChatRecallSkipsDisabledInternalAndMissingChatsWithoutAcquiringResources(t *testing.T) {
	var acquired atomic.Int32
	h, fields, completions := nativeContextReadFixture(t, func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" {
			acquired.Add(1)
		}
		return nil, nil
	})
	configured := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
	if reply := h.setting("user-1", "save-device", configured.Copy().Merge(j.New("memoryContext", j.New("enabled", false)))); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	input := fields.Copy().Merge(j.New("domain", "chat-background", "command", "recall", "user", "user-1", "callId", "disabled"))
	if reply := h.privateCall(input); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if reply := h.setting("user-1", "save-device", configured); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(chat.Get("metadata")).Set("meta", j.New("system", j.New("kind", "worker", "ownerUserId", "user-1", "jobId", "worker-job")))
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	for _, session := range []string{"chat", "missing"} {
		if reply := h.privateCall(input.Copy().Merge(j.New("callId", session, "sessionId", session))); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	if acquired.Load() != 0 || completions.Load() != 0 {
		t.Fatal("skipped recall acquired resources or generated a reply", acquired.Load(), completions.Load())
	}
}
