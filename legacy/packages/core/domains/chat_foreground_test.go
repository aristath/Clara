package domains

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeForegroundOwnsModelToolContinuationAndCanonicalPublication(t *testing.T) {
	var mu sync.Mutex
	requests, snapshots := []any{}, []any{}
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/models" {
			jsonResponse(w, 200, []any{j.New("id", "chosen-chat", "context", float64(200000))})
			return
		}
		if r.URL.Path == "/api/aliases" {
			jsonResponse(w, 200, []any{})
			return
		}
		input, err := body(r)
		if err != nil || input.Get("model") != "chosen-chat" || r.Header.Get("x-inference-priority") != "interactive" {
			t.Error(r.URL, input, err, r.Header)
		}
		mu.Lock()
		requests = append(requests, input)
		index := len(requests)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		if index == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"discover-web\",\"type\":\"function\",\"function\":{\"name\":\"tools_list\",\"arguments\":\"{\\\"group\\\":\\\"web\\\"}\"}}]}}]}\n\n")
		} else {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Your native answer.\"}}],\"usage\":{\"prompt_tokens\":200,\"completion_tokens\":8,\"total_tokens\":208}}\n\n")
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	})))
	defer provider.Close()
	h := settingsApplication(t, func(_ context.Context, action, user string, args any) (any, error) {
		if action == "contextProvider" {
			q := objectValue(args)
			if q.Get("provider") == "mcp-pool" {
				return j.New("handles", []any{}, "states", []any{}), nil
			}
		}
		if action == "domainObservations" {
			if q := objectValue(objectValue(args).Get("contextSnapshot")); q != nil && q.Get("command") == "save" {
				mu.Lock()
				snapshots = append(snapshots, j.Clone(q.Get("snapshot")))
				mu.Unlock()
			}
		}
		return j.New(), nil
	})
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Stable native context {{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", provider.URL+"/v1", "defaultModel", "chosen-chat", "contextSize", float64(200000), "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Native", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", "Please answer", "requestId", "input"))); err != nil {
		t.Fatal(err)
	}
	if err := h.liveRuns.BindHost(context.Background(), "native-test"); err != nil {
		t.Fatal(err)
	}
	reply := h.liveRuns.Call(context.Background(), fields.Copy().Merge(j.New("command", "create", "executionHost", "native-test", "id", "native-run", "callId", "native-run")))
	if reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	c, err := h.prepareChatContext(context.Background(), "user-1", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Please answer")}), "native-run")
	if err != nil {
		t.Fatal(err)
	}
	defer c.exposure.close()
	f := &chatForeground{c: c, id: "native-run", host: "native-test"}
	if err := f.execute(); err != nil {
		t.Fatal(err)
	}
	if _, err := f.live("finish", j.New("status", "done")); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 2 || len(snapshots) != 2 {
		t.Fatalf("requests=%s snapshots=%s", j.Encode(requests), j.Encode(snapshots))
	}
	second := objectValue(requests[1])
	if !strings.Contains(string(j.Encode(second.Get("messages"))), `"tool_call_id":"discover-web"`) || !strings.Contains(string(j.Encode(second.Get("tools"))), `"name":"read_url"`) {
		t.Fatal("tool discovery did not reach the next native request", string(j.Encode(second)))
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	rows := values(chat.Get("messages"))
	if len(rows) != 3 || !strings.Contains(string(j.Encode(objectValue(rows[1]).Get("content"))), "discover-web") || contextText(objectValue(rows[2])) != "Your native answer." || f.run.Get("status") != "done" {
		t.Fatal("native continuation lost canonical output", string(j.Encode(chat)), string(j.Encode(f.run)))
	}
}

func TestNativeForegroundStartsSharedToolSupervisionWithoutBackgroundStartup(t *testing.T) {
	var calls atomic.Int32
	var path string
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		w.Header().Set("Content-Type", "text/event-stream")
		if calls.Add(1) == 1 {
			call := j.New("index", float64(0), "id", "read-once", "type", "function", "function", j.New("name", "read_file", "arguments", string(j.Encode(j.New("path", path)))))
			fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", float64(0), "delta", j.New("tool_calls", []any{call}), "finish_reason", "tool_calls")})))
			return
		}
		if !strings.Contains(string(j.Encode(input.Get("messages"))), "Native foreground file") {
			t.Error("model did not receive the actual tool result", string(j.Encode(input)))
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Read the native file.\"}}]}\n\ndata: [DONE]\n\n")
	})
	path = filepath.Join(h.root, "note.txt")
	if err := os.WriteFile(path, []byte("Native foreground file"), 0600); err != nil {
		t.Fatal(err)
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Lazy tool startup", "now", float64(1000))
	for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Read my file", "requestId", "read")} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := h.startPersistentChat(ctx, "user-1", "native-lazy-tool", j.New("sessionId", "chat", "messages", []any{})); err != nil {
		t.Fatal(err)
	}
	if err := h.waitChatRun(ctx, "user-1", "native-lazy-tool"); err != nil {
		observed, _ := h.callback(context.Background(), "domainObservations", "user-1", nil)
		t.Fatal("native foreground did not start its required tool supervisor", err, calls.Load(), string(j.Encode(observed)), string(j.Encode(h.conversations.Checkpoint())))
	}
	state, err := h.liveRuns.Snapshot("user-1", "native-lazy-tool")
	if err != nil || state.Get("status") != "done" || calls.Load() != 2 {
		t.Fatal(state, err, calls.Load())
	}
}
