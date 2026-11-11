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

// These assertions come from the TS execution cases, but use actual canonical
// chats and controlled HTTP responses instead of mocked execution callbacks.
func TestNativeForegroundAnswerRecoveryAndGuardContracts(t *testing.T) {
	reasoning := map[string]string{
		"reasoning-intent-prefix":   "<think>I'll read it as the daily total.</think>That is how I interpret your message.",
		"reasoning-intent-quoted":   `<think>The notice matched "I'll read" and "I'll write".</think>No external action is needed.`,
		"reasoning-intent-multiple": "First point.<think>I'll read this as a preference.</think>Second point.<think>I'll write a concise answer.</think>Final point.",
		"reasoning-intent-short":    "<think>I'll read this as a preference.</think>Understood.",
		"reasoning-intent-unclosed": "The answer is above.<think>I'll write a shorter explanation",
		"reasoning-intent-case":     "<THINK>I'll read it as a preference.</THINK>No external action is needed.",
	}
	modes := []string{"empty", "reasoning", "unsuccessful", "tool-silent", "visible-then-empty", "guard-disabled", "guard-exhausted", "pre-turn", "guard-after-tool", "template-guard-notices", "context-before-text", "context-after-text"}
	for _, name := range []string{"prefix", "quoted", "multiple", "short", "unclosed", "case"} {
		modes = append(modes, "reasoning-intent-"+name)
	}
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			var mu sync.Mutex
			requests := []*j.Object{}
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, request *j.Object) {
				mu.Lock()
				requests = append(requests, objectValue(j.Clone(request)))
				index := len(requests)
				mu.Unlock()
				if mode == "context-before-text" && index == 1 {
					jsonResponse(w, 400, j.New("error", j.New("message", "maximum context length is 8192 tokens")))
					return
				}
				delta := j.New("content", "A visible final answer.")
				switch {
				case mode == "guard-after-tool" && index == 1 || mode == "template-guard-notices" && index == 2:
					delta = j.New("tool_calls", []any{j.New("index", 0, "id", "save-note", "type", "function", "function", j.New("name", "conversation_memory_write", "arguments", `{"content":"Read confirmation"}`))})
				case mode == "guard-after-tool" && index == 2 || mode == "template-guard-notices" && index == 1:
					delta.Set("content", "I'll read the file now.")
				case mode == "empty" && index == 1 || mode == "visible-then-empty" && index == 2:
					delta.Set("content", "")
				case mode == "reasoning" && index == 1 || mode == "tool-silent" && index == 2 || mode == "unsuccessful":
					delta.Set("content", "<think>Private planning.</think>")
				case (mode == "tool-silent" || mode == "visible-then-empty") && index == 1:
					content := ""
					if mode == "visible-then-empty" {
						content = "Ready."
					}
					delta = j.New("content", content, "tool_calls", []any{j.New("index", 0, "id", "inspect", "type", "function", "function", j.New("name", "tools_list", "arguments", "{}"))})
				case mode == "guard-disabled" || mode == "guard-exhausted":
					delta.Set("content", "I'll read the file now.")
				case mode == "context-after-text":
					delta.Set("content", "partial response")
				}
				if content, ok := reasoning[mode]; ok {
					delta.Set("content", content)
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
				if mode == "context-after-text" {
					fmt.Fprint(w, "data: {\"error\":{\"message\":\"maximum context length is 8192 tokens\"}}\n\n")
					return
				}
				fmt.Fprint(w, "data: [DONE]\n\n")
			})
			settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
			guard := mode == "guard-exhausted" || mode == "pre-turn" || mode == "guard-after-tool" || mode == "template-guard-notices" || strings.HasPrefix(mode, "reasoning-intent-")
			settings.Set("toolIntentGuard", j.New("enabled", guard, "preTurnPhrases", []any{"check", "logs"}, "postTurnPhrases", []any{"I'll read", "I'll write"}))
			if mode == "template-guard-notices" {
				objectValue(settings.Get("toolIntentGuard")).Merge(j.New("preTurnPhrases", []any{"inspect"}))
				path := filepath.Join(h.root, "CONTEXT.md")
				original, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				template := string(original)
				for name, content := range map[string]string{"FORMAT_PRE_TURN_GUARD": "Inspect as needed: {{DATA}}", "FORMAT_POST_TURN_GUARD": "Use an tool: {{DATA}}"} {
					start := strings.Index(template, "{{#"+name+"}}") + len("{{#"+name+"}}")
					end := strings.Index(template[start:], "{{/"+name+"}}") + start
					template = template[:start] + content + template[end:]
				}
				if err := os.WriteFile(path, []byte(template), 0600); err != nil {
					t.Fatal(err)
				}

			}
			if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			userText := "Hello"
			if mode == "pre-turn" {
				userText = "Please check the logs"
			}
			if mode == "template-guard-notices" {
				userText = "inspect notes.md"
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Native parity", "now", float64(1000))
			for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", userText, "requestId", "user-input")} {
				if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := h.startPersistentChat(ctx, "user-1", "parity-run", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", userText)})); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "parity-run"); err != nil {
				t.Fatal(err)
			}
			state, err := h.liveRuns.Snapshot("user-1", "parity-run")
			if err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			defer mu.Unlock()
			wantRequests, wantStatus := 2, "done"
			switch mode {
			case "tool-silent", "template-guard-notices":
				wantRequests = 3
			case "guard-exhausted":
				wantRequests, wantStatus = 3, "error"
			case "unsuccessful":
				wantStatus = "error"
			case "guard-disabled", "pre-turn":
				wantRequests = 1
			case "context-after-text":
				wantRequests, wantStatus = 1, "error"
			}
			if strings.HasPrefix(mode, "reasoning-intent-") {
				wantRequests = 1
			}
			if len(requests) != wantRequests || state.Get("status") != wantStatus {
				t.Fatal("native request/termination behavior changed", len(requests), wantRequests, string(j.Encode(state)))
			}
			last := requests[len(requests)-1]
			wire := string(j.Encode(last.Get("messages")))
			activity := string(j.Encode(h.activity.recent("user-1", 0)))
			if strings.HasPrefix(mode, "reasoning-intent-") && strings.Contains(activity, "tool_intent_guard.post_turn") {
				t.Fatal("reasoning-only tool-intent language triggered a correction", activity)
			}
			switch mode {
			case "guard-after-tool", "template-guard-notices":
				note, err := h.conversationState("working-memory", fields.Copy().Merge(j.New("command", "read")))
				if err != nil || note != "Read confirmation" || !strings.Contains(wire, `"tool_call_id":"save-note"`) {
					t.Fatal("guard continuation did not execute and retain the real tool result", note, err, wire)
				}
				if mode == "guard-after-tool" && strings.Contains(activity, "tool_intent_guard.post_turn") {
					t.Fatal("guard corrected an answer after a real tool had run", activity)
				}
				if mode == "template-guard-notices" && (!strings.Contains(string(j.Encode(requests[0].Get("messages"))), "Inspect as needed: inspect") || !strings.Contains(string(j.Encode(requests[1].Get("messages"))), "Use an tool: I'll read") || !strings.Contains(activity, "tool_intent_guard.post_turn")) {
					t.Fatal("configured correction wording or activity was lost", requests, activity)
				}
			case "empty", "reasoning", "tool-silent", "unsuccessful":
				if objectValue(last.Get("chat_template_kwargs")).Get("enable_thinking") != false || !strings.Contains(wire, "without a visible response") || strings.Contains(wire, "Private planning") || !strings.Contains(activity, "chat.response.recovery") {
					t.Fatal("answer recovery lost its notice or promoted reasoning", string(j.Encode(last)), activity)
				}
				if mode == "tool-silent" {
					calls, results := 0, 0
					for _, value := range values(state.Get("streamEvents")) {
						part := objectValue(value)
						if part.Get("id") == "inspect" && part.Get("type") == "tool_call" {
							calls++
						}
						if part.Get("id") == "inspect" && part.Get("type") == "tool_result" {
							results++
						}
					}
					if calls != 1 || results != 1 || !strings.Contains(wire, `"tool_call_id":"inspect"`) {
						t.Fatal("answer recovery repeated or forgot its accepted tool", string(j.Encode(state)), wire)
					}
				}
			case "guard-disabled":
				if strings.Contains(activity, "tool_intent_guard.") {
					t.Fatal("disabled guard corrected the response", activity)
				}
			case "guard-exhausted":
				if !strings.Contains(stringValue(state.Get("error")), "after 2 correction attempts") {
					t.Fatal("guard exhausted silently or changed its existing safeguard", state)
				}
			case "pre-turn":
				if !strings.Contains(wire, "Matched trigger phrase(s): check, logs") || !strings.Contains(activity, "tool_intent_guard.pre_turn") {
					t.Fatal("pre-turn notice or activity was lost", wire, activity)
				}
			case "context-after-text":
				if !strings.Contains(stringValue(state.Get("error")), "maximum context length is 8192 tokens") || !strings.Contains(string(j.Encode(state.Get("streamEvents"))), "partial response") {
					t.Fatal("context error lost already streamed progress", state)
				}
			}
		})
	}
}

func TestNativeForegroundPreservesIntentionalSilence(t *testing.T) {
	for _, mode := range []string{"own-thought", "follow-up", "autonomy", "inner-profile", "playbook-profile"} {
		t.Run(mode, func(t *testing.T) {
			var mu sync.Mutex
			requests := []*j.Object{}
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, request *j.Object) {
				mu.Lock()
				requests = append(requests, objectValue(j.Clone(request)))
				mu.Unlock()
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"<think>A private thought.</think>\"}}]}\n\ndata: [DONE]\n\n")
			})
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Intentional silence", "now", float64(1000))
			for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Hello", "requestId", "original")} {
				if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
					t.Fatal(err)
				}
			}
			body := j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Hello")})
			meta := j.New()
			switch mode {
			case "own-thought":
				if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "assistant", "content", "Earlier response", "requestId", "earlier"))); err != nil {
					t.Fatal(err)
				}
				body.Set("newThoughtMessageId", float64(2))
			case "follow-up":
				body.Set("followUp", true)
			case "autonomy":
				meta.Set("system", j.New("kind", "autonomy", "autonomyKind", "user", "ownerUserId", "user-1"))
			case "inner-profile", "playbook-profile":
				profile := "inner_thought"
				if mode == "playbook-profile" {
					profile = "playbooks"
				}
				meta.Set("system", j.New("kind", "worker", "jobId", "worker", "ownerUserId", "user-1", "profile", profile))
			}
			if len(meta.Keys()) > 0 {
				chat, err := h.contextDocument(fields)
				if err != nil {
					t.Fatal(err)
				}
				objectValue(chat.Get("metadata")).Set("meta", meta)
				if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
					t.Fatal(string(j.Encode(reply)))
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := h.startPersistentChat(ctx, "user-1", "silent-run", body); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "silent-run"); err != nil {
				t.Fatal(err)
			}
			state, err := h.liveRuns.Snapshot("user-1", "silent-run")
			mu.Lock()
			defer mu.Unlock()
			if err != nil || state.Get("status") != "done" || len(requests) != 1 || strings.Contains(string(j.Encode(h.activity.recent("user-1", 0))), "chat.response.recovery") {
				t.Fatal("intentional silence triggered foreground answer recovery", state, err, len(requests))
			}
			if mode == "own-thought" && (requests[0].Get("continue_final_message") != false || objectValue(requests[0].Get("chat_template_kwargs")).Get("preserve_thinking") != true) {
				t.Fatal("own-thought request lost its reasoning controls", requests[0])
			}
		})
	}
}
