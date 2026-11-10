package domains

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The predecessor assertions use the real native settings and HTTP owners,
// with only the independent Songya service replaced by a controlled provider.
func TestChatRecallPreview(t *testing.T) {
	for _, test := range []struct {
		name, text, role, status    string
		disabled, unavailable, many bool
	}{
		{name: "direct and connected", text: "My garden", status: "ready"},
		{name: "visible assistant", text: "<think>private reasoning</think>\nThe visible reply.", role: "assistant", status: "ready"},
		{name: "all server results", text: "message", status: "ready", many: true},
		{name: "disabled", text: "message", status: "disabled", disabled: true},
		{name: "unavailable", text: "message", status: "unavailable", unavailable: true},
		{name: "reasoning only", text: "<think>private reasoning</think>", role: "assistant", status: "no_text"},
	} {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				input, err := body(r)
				if err != nil || r.Method != "POST" || r.URL.Path != "/api/recall" {
					t.Errorf("unexpected recall request: %s %s %v", r.Method, r.URL, err)
				}
				text := test.text
				if test.role == "assistant" {
					text = "The visible reply."
				}
				want := j.New("messages", []any{text}, "owners", []any{"user-1", "clara"})
				if string(j.Encode(input)) != string(j.Encode(want)) {
					t.Errorf("provider request changed: %s", j.Encode(input))
				}
				if test.unavailable {
					jsonResponse(w, 503, j.New("error", "temporarily unavailable"))
					return
				}
				items := []any{
					j.New("id", "direct", "score", 0.9, "content", "Direct evidence", "reason", "semantic"),
					j.New("id", "connected", "score", nil, "content", "Connected evidence", "reason", "connection", "origin_id", "direct", "depth", 1,
						"path", []any{j.New("from", "direct", "to", "connected", "type", "related_to")}),
				}
				if test.many {
					items = nil
					for i := range 150 {
						items = append(items, j.New("id", fmt.Sprint(i), "score", 0.01, "content", "Server-selected evidence"))
					}
				}
				jsonResponse(w, 200, j.New("results", []any{j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", items)}))
			})))
			defer server.Close()
			h := settingsApplication(t, nil)
			for op, settings := range map[string]*j.Object{
				"save-device": j.New("songyaBaseUrl", server.URL, "memoryContext", j.New("enabled", !test.disabled)),
			} {
				if reply := h.setting("user-1", op, settings); reply.Has("error") {
					t.Fatal(string(j.Encode(reply)))
				}
			}
			input := j.New("text", test.text)
			if test.role != "" {
				input.Set("role", test.role)
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", "/api/memory/recall-preview", bytes.NewReader(j.Encode(input)))
			if !h.Serve(w, r, "user-1", false) || w.Code != 200 {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
			raw, err := j.Decode(w.Body.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			result := objectValue(raw)
			if result.Get("status") != test.status {
				t.Fatal(w.Body.String())
			}
			wantCalls := 1
			if test.disabled || test.status == "no_text" {
				wantCalls = 0
			}
			if calls != wantCalls {
				t.Fatalf("recall calls=%d, want %d", calls, wantCalls)
			}
			candidates := values(result.Get("candidates"))
			switch {
			case test.many:
				if len(candidates) != 150 || objectValue(candidates[149]).Get("reason") != "semantic" {
					t.Fatal(w.Body.String())
				}
			case test.unavailable:
				if len(candidates) != 0 || !strings.Contains(w.Body.String(), "temporarily unavailable") {
					t.Fatal(w.Body.String())
				}
			case test.status == "ready":
				if len(candidates) != 2 {
					t.Fatal(w.Body.String())
				}
				connected := objectValue(candidates[1])
				if connected.Get("id") != "connected" || connected.Get("reason") != "connection" || connected.Get("score") != nil || connected.Get("origin_id") != "direct" || connected.Get("depth") != float64(1) || len(values(connected.Get("path"))) != 1 {
					t.Fatal(w.Body.String())
				}
			}
			for _, key := range []string{"minScore", "limit", "timeoutMs"} {
				if result.Has(key) {
					t.Fatalf("unexpected local policy %s", key)
				}
			}
		})
	}
}

func TestChatRecallPreviewInvalidInput(t *testing.T) {
	h := settingsApplication(t, nil)
	for _, input := range []any{j.New("text", " "), j.New("text", "message", "role", "system")} {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("POST", "/api/memory/recall-preview", bytes.NewReader(j.Encode(input))), "user-1", false)
		if w.Code != 400 {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
	}
}

func TestNativeForegroundUsesConfiguredRecallRegardlessOfPublicPreparationFlag(t *testing.T) {
	var baseline []any
	for _, flag := range []bool{true, false} {
		t.Run(fmt.Sprint(flag), func(t *testing.T) {
			var mu sync.Mutex
			queries := []any{}
			recall := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				input, err := body(r)
				if err != nil {
					t.Error(err)
					return
				}
				mu.Lock()
				queries = append(queries, j.Clone(input.Get("messages")))
				mu.Unlock()
				results := []any{}
				for range values(input.Get("messages")) {
					results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", false,
						"items", []any{j.New("id", "memory", "content", "A remembered garden preference", "score", 0.9)}))
				}
				jsonResponse(w, 200, j.New("results", results))
			})))
			defer recall.Close()
			var models atomic.Int32
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				models.Add(1)
				if !strings.Contains(string(j.Encode(input.Get("messages"))), "A remembered garden preference") {
					t.Error("configured memory did not reach the model", string(j.Encode(input)))
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"A useful answer.\"}}]}\n\ndata: [DONE]\n\n")
			})
			settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
			settings.Merge(j.New("songyaBaseUrl", recall.URL, "memoryContext", j.New("enabled", true)))
			if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Configured recall", "now", float64(1000))
			for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "What should I plant in my garden?", "requestId", "question")} {
				if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			preview := h.chatRecallLifecycle(ctx, j.New("command", "preview-context", "user", "user-1", "callId", "preview", "body", j.New("sessionId", "chat", "retrieveMemories", false)))
			if preview.Has("error") || models.Load() != 0 || len(queries) != 0 {
				t.Fatal("preview ignored its explicit no-recall selection", preview, models.Load(), queries)
			}
			if _, err := h.startPersistentChat(ctx, "user-1", "recall-run", j.New("sessionId", "chat", "retrieveMemories", flag, "messages", []any{})); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "recall-run"); err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(queries) == 0 || models.Load() != 1 {
				t.Fatal("foreground did not use configured recall", queries, models.Load())
			}
			if flag {
				baseline = queries
			} else if !j.DeepEqual(queries, baseline) {
				t.Fatal("public preparation flag changed automatic recall", string(j.Encode(queries)), string(j.Encode(baseline)))
			}
		})
	}
}
