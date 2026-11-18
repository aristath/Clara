package domains

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeForegroundKeepsRequestControlsAcrossToolContinuations(t *testing.T) {
	for _, mode := range []string{"ordinary", "own-thought", "unknown-metadata"} {
		t.Run(mode, func(t *testing.T) {
			var mu sync.Mutex
			requests := []*j.Object{}
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				mu.Lock()
				requests = append(requests, objectValue(j.Clone(input)))
				index := len(requests)
				mu.Unlock()
				delta := j.New("content", "Done.")
				if index == 1 {
					delta = j.New("tool_calls", []any{j.New("index", 0, "id", "inspect", "type", "function", "function", j.New("name", "tools_list", "arguments", "{}"))})
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
			})
			if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Stable instructions.{{CHAT_MESSAGES}}{{#NEW_THOUGHT}}{{#MESSAGE_CONTINUATION}}No new user message has arrived.{{/MESSAGE_CONTINUATION}}{{/NEW_THOUGHT}}"), 0600); err != nil {
				t.Fatal(err)
			}
			settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
			settings.Merge(j.New("reasoningLevels", []any{"off", "low", "high"}, "defaultReasoningEffort", "high", "recentHistoryPercent", 0))
			if mode == "unknown-metadata" {
				// The provider lists queue-model only. This selected model has no
				// known context size, so admission must use the existing fallback.
				settings.Merge(j.New("defaultModel", "unlisted-model", "contextSize", float64(0)))
			}
			if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Request controls", "now", float64(1000))
			for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Hello", "requestId", "original")} {
				if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
					t.Fatal(err)
				}
			}
			body := j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Hello")}, "maxTokens", float64(256))
			effort := "low"
			if mode == "own-thought" {
				effort = "off"
				if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "assistant", "content", "Previous answer", "requestId", "previous"))); err != nil {
					t.Fatal(err)
				}
				body.Set("newThoughtMessageId", float64(2))
				body.Set("messages", []any{})
			}
			chat, err := h.contextDocument(fields)
			if err != nil {
				t.Fatal(err)
			}
			objectValue(chat.Get("metadata")).Set("meta", j.New("reasoning_effort", effort, "tts_enabled", true))
			if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := h.startPersistentChat(ctx, "user-1", "controls-run", body); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "controls-run"); err != nil {
				t.Fatal(err)
			}
			state, err := h.liveRuns.Snapshot("user-1", "controls-run")
			mu.Lock()
			defer mu.Unlock()
			if err != nil || state.Get("status") != "done" || len(requests) != 2 {
				t.Fatal("request controls prevented normal continuation", err, state, len(requests))
			}
			wantEffort := effort
			if mode == "own-thought" {
				wantEffort = "high"
			}
			for _, request := range requests {
				if objectValue(request.Get("chat_template_kwargs")).Get("clara_context_authoritative") != true {
					t.Fatal("compiled CONTEXT lost authority at transport", request)
				}
				if request.Get("reasoning_effort") != wantEffort || request.Get("max_tokens") != float64(256) {
					t.Fatal("selected effort/output budget did not reach every real model request", string(j.Encode(request)))
				}
				messages := values(request.Get("messages"))
				if mode == "own-thought" {
					last := objectValue(messages[len(messages)-1])
					if last.Get("role") != "system" || last.Get("name") != "clara_control" || !strings.Contains(stringValue(last.Get("content")), "No new user message has arrived.") || strings.Contains(stringValue(objectValue(messages[0]).Get("content")), "No new user message has arrived.") || request.Get("continue_final_message") != false || objectValue(request.Get("chat_template_kwargs")).Get("preserve_thinking") != true {
						t.Fatal("own-thought controls were dropped or promoted into the system header", string(j.Encode(request)))
					}
				}
			}
			if !strings.Contains(string(j.Encode(requests[1].Get("messages"))), `"tool_call_id":"inspect"`) {
				t.Fatal("request controls replaced the paired tool continuation", requests)
			}
			for _, value := range values(state.Get("streamEvents")) {
				part := objectValue(value)
				if part.Get("type") == "audio" || part.Get("type") == "tool_call" && part.Get("name") != "tools_list" {
					t.Fatal("speech was generated without an explicit model tool call", string(j.Encode(part)))
				}
			}
			chat, err = h.contextDocument(fields)
			if err != nil || objectValue(objectValue(chat.Get("metadata")).Get("meta")).Get("reasoning_effort") != effort {
				t.Fatal("request controls overwrote the saved reasoning preference", err, chat)
			}
		})
	}
}
