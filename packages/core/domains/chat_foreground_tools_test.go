package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeForegroundPresenceKeepsItsNormalContinuation(t *testing.T) {
	for _, mode := range []string{"visible", "failed", "reasoning"} {
		t.Run(mode, func(t *testing.T) {
			var mu sync.Mutex
			requests := []*j.Object{}
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				mu.Lock()
				requests = append(requests, objectValue(j.Clone(input)))
				index := len(requests)
				mu.Unlock()
				delta := j.New("content", "Here is my final answer.")
				if index == 1 {
					text, args := "Here is my answer.", `{"text":"Ready"}`
					if mode == "failed" {
						args = "{}"
					}
					if mode == "reasoning" {
						text, args = "<think>planning</think>", `{"text":"Working"}`
					}
					delta = j.New("content", text, "tool_calls", []any{j.New("index", 0, "id", "presence", "type", "function", "function", j.New("name", "presence_write", "arguments", args))})
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
			})
			if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Instructions {{#RUNTIME_CONTEXT}}Room snapshot:\n{{ROOM}}{{/RUNTIME_CONTEXT}}{{CHAT_MESSAGES}}"), 0600); err != nil {
				t.Fatal(err)
			}
			seed := finishDomain(h, j.New("domain", "tool", "user", "user-1", "op", "presence_write", "callId", "initial-presence", "args", j.New("text", "REFRESH_BEFORE"), "now", float64(1000)))
			if seed.Has("error") {
				t.Fatal(string(j.Encode(seed)))
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Presence continuation", "now", float64(1000))
			for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Hello", "requestId", "original")} {
				if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := h.startPersistentChat(ctx, "user-1", "presence-run", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Hello")})); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "presence-run"); err != nil {
				t.Fatal(err)
			}
			state, err := h.liveRuns.Snapshot("user-1", "presence-run")
			mu.Lock()
			defer mu.Unlock()
			if err != nil || len(requests) != 2 || state.Get("status") != "done" {
				t.Fatal("presence incorrectly terminated or restarted the model loop", len(requests), state, err)
			}
			wire := string(j.Encode(requests[1].Get("messages")))
			if !strings.Contains(wire, `"tool_call_id":"presence"`) || strings.Contains(wire, "without a visible response") {
				t.Fatal("presence result did not continue through the normal model turn", wire)
			}
			if !strings.Contains(string(j.Encode(requests[0].Get("messages"))), "REFRESH_BEFORE") || strings.Count(wire, "Room snapshot:") != 1 {
				t.Fatal("room context was lost or duplicated on tool continuation", requests)
			}
			if mode != "failed" {
				room := "Ready"
				if mode == "reasoning" {
					room = "Working"
				}
				found := false
				for _, value := range values(requests[1].Get("messages")) {
					message := objectValue(value)
					if message.Get("name") == "clara_runtime" && strings.Contains(stringValue(message.Get("content")), room) {
						found = true
					}
				}
				if !found {
					t.Fatal("the next generation did not refresh saved presence", wire)
				}
			}
			calls, results := 0, 0
			for _, value := range values(state.Get("streamEvents")) {
				part := objectValue(value)
				if part.Get("id") == "presence" && part.Get("type") == "tool_call" {
					calls++
				}
				if part.Get("id") == "presence" && part.Get("type") == "tool_result" {
					results++
					if (part.Get("isError") == true) != (mode == "failed") {
						t.Fatal("presence outcome changed", string(j.Encode(part)))
					}
				}
			}
			if calls != 1 || results != 1 {
				t.Fatal("presence tool trace was lost or repeated", string(j.Encode(state)))
			}
		})
	}
}

func TestNativeForegroundTerminationArchivesThePrivateThoughtWithoutAnotherModelTurn(t *testing.T) {
	var mu sync.Mutex
	requests := 0
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		mu.Lock()
		requests++
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"end-thought\",\"type\":\"function\",\"function\":{\"name\":\"inner_thought_terminate\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/clara/chats"), "sessionId", "private-thought", "userId", "clara", "name", "Private thought", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(chat.Get("metadata")).Set("meta", j.New("system", j.New("kind", "inner_thought", "ownerUserId", "clara"), "innerThought", j.New("status", "active", "source", j.New())))
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := h.startPersistentChat(ctx, "clara", "thought-run", j.New("sessionId", "private-thought", "messages", []any{})); err != nil {
		t.Fatal(err)
	}
	if err := h.waitChatRun(ctx, "clara", "thought-run"); err != nil {
		t.Fatal(err)
	}
	state, err := h.liveRuns.Snapshot("clara", "thought-run")
	chat, readErr := h.contextDocument(fields)
	mu.Lock()
	defer mu.Unlock()
	if err != nil || readErr != nil || requests != 1 || state.Get("status") != "done" || objectValue(chat.Get("metadata")).Get("archived_at") == nil {
		t.Fatal("private termination failed or generated another model turn", requests, state, err, chat, readErr)
	}
	if !strings.Contains(string(j.Encode(state.Get("streamEvents"))), "Private thought session archived.") {
		t.Fatal("private termination lost its accepted tool result", string(j.Encode(state)))
	}
}

func TestNativeForegroundWaitsForMCPObservationRecoveryWithoutRepeatingInference(t *testing.T) {
	var requests, unavailable atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		index := requests.Add(1)
		delta := j.New("content", "The note is saved.")
		if index == 1 {
			unavailable.Store(2)
			delta = j.New("content", "Saving the note.", "tool_calls", []any{j.New("index", 0, "id", "save-note", "type", "function", "function", j.New("name", "conversation_memory_write", "arguments", `{"content":"Accepted note"}`))})
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
	})
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "acquire" && unavailable.Load() > 0 {
			unavailable.Add(-1)
			return nil, errors.New("physical MCP observation host is restarting")
		}
		return original(ctx, action, user, args)
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Observation recovery", "now", float64(1000))
	for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Save the note", "requestId", "original")} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := h.startPersistentChat(ctx, "user-1", "observation-run", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Save the note")})); err != nil {
		t.Fatal(err)
	}
	if err := h.waitChatRun(ctx, "user-1", "observation-run"); err != nil {
		t.Fatal(err)
	}
	state, err := h.liveRuns.Snapshot("user-1", "observation-run")
	note, readErr := h.conversationState("working-memory", fields.Copy().Merge(j.New("command", "read")))
	if err != nil || readErr != nil || state.Get("status") != "done" || requests.Load() != 2 || unavailable.Load() != 0 || note != "Accepted note" {
		t.Fatal("a read-only provider outage lost the accepted model/tool work", requests.Load(), state, err, note, readErr)
	}
	for _, value := range values(state.Get("streamEvents")) {
		if part := objectValue(value); part.Get("id") == "save-note" && part.Get("type") == "tool_result" && part.Get("isError") == true {
			t.Fatal("transient MCP observation became a permanent model-facing failure", string(j.Encode(part)))
		}
	}
}
