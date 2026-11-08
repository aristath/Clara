package domains

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeForegroundSteeringRetainsPublishedProgressAndSourceReferences(t *testing.T) {
	for _, mode := range []string{"model-stream", "tool-discovery"} {
		t.Run(mode, func(t *testing.T) {
			var h *Handler
			var injected sync.Once
			var steerID atomic.Int64
			steer := func() {
				injected.Do(func() {
					content := j.New("version", float64(1), "parts", []any{j.New("type", "text", "text", "A spoken correction", "source", "speech")})
					reply := h.liveRuns.Call(context.Background(), j.New("command", "steer", "userId", "user-1", "id", "steered-run", "callId", "spoken-correction", "requestId", "spoken-correction", "content", content, "options", "{}"))
					if reply.Has("error") {
						t.Error(string(j.Encode(reply)))
					}
					steerID.Store(int64(contextNumber(objectValue(objectValue(reply.Get("value")).Get("receipt")).Get("message_id"))))
				})
			}
			var mu sync.Mutex
			requests := []*j.Object{}
			h = nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, request *j.Object) {
				mu.Lock()
				requests = append(requests, objectValue(j.Clone(request)))
				index := len(requests)
				mu.Unlock()
				delta := j.New("content", "Steered reply.")
				if index == 1 {
					if mode == "model-stream" {
						steer()
						delta.Set("content", "<think>Hidden reasoning.</think>Earlier answer")
					} else {
						delta = j.New("tool_calls", []any{j.New("index", 0, "id", "discover", "type", "function", "function", j.New("name", "tools_list", "arguments", `{"group":"web"}`))})
					}
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
			})
			if mode == "tool-discovery" {
				original := h.effect
				h.effect = func(ctx context.Context, action, user string, value any) (any, error) {
					q := objectValue(value)
					if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "ensure" {
						steer()
					}
					return original(ctx, action, user, value)
				}
				configured := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
				configured.Set("mcpServers", []any{j.New("name", "searxng", "command", "fixture", "group", "web")})
				if reply := h.setting("user-1", "save-device", configured); reply.Has("error") {
					t.Fatal(string(j.Encode(reply)))
				}
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Steering parity", "now", float64(1000))
			for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Original request", "requestId", "original")} {
				if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := h.startPersistentChat(ctx, "user-1", "steered-run", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Original request")})); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "steered-run"); err != nil {
				t.Fatal(err)
			}
			state, err := h.liveRuns.Snapshot("user-1", "steered-run")
			if err != nil || state.Get("status") != "done" || state.Get("acceptingSteers") != false || len(values(state.Get("steeringQueue"))) != 0 || steerID.Load() == 0 {
				t.Fatal("steering did not settle", state, err, steerID.Load())
			}
			mu.Lock()
			defer mu.Unlock()
			if len(requests) != 2 {
				t.Fatal("steering lost input or generated an extra turn", len(requests), string(j.Encode(state)))
			}
			wire := string(j.Encode(requests[1].Get("messages")))
			if !strings.Contains(wire, "A spoken correction") || !strings.Contains(wire, "Spoken message transcribed from audio") || !strings.Contains(wire, fmt.Sprintf(`\"message_id\":%d`, steerID.Load())) || !strings.Contains(wire, `\"created_at\":`) || strings.Contains(wire, "Hidden reasoning") {
				t.Fatal("steering lost speech/source provenance or promoted reasoning", wire)
			}
			progress := "Earlier answer"
			if mode == "tool-discovery" {
				progress = `"tool_call_id":"discover"`
			}
			if strings.Index(wire, progress) < 0 || strings.Index(wire, progress) > strings.Index(wire, "A spoken correction") {
				t.Fatal("steer continuation was blind to its preceding answer/tool result", wire)
			}
			chat, err := h.contextDocument(fields)
			users, steeredAnswers := 0, 0
			for _, value := range values(chat.Get("messages")) {
				message := objectValue(value)
				if message.Get("role") == "user" {
					users++
				}
				if conversations.DisplayText(conversations.NormalizeContent(message.Get("content"))) == "Steered reply." {
					steeredAnswers++
				}
			}
			if err != nil || users != 2 || steeredAnswers != 1 {
				t.Fatal("steering rewrote or duplicated canonical messages", string(j.Encode(chat)), err)
			}
		})
	}
}

func TestNativeForegroundClosesAdmissionWithoutLosingAnAlreadyAcceptedSteer(t *testing.T) {
	var h *Handler
	injected := false
	h = settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		// The cold observation read occurs after pending() snapshots the live
		// queue and before stop-steering closes admission. Admit a real input
		// at exactly that boundary rather than racing a timer against a model.
		if action == "domainObservations" && args == nil && !injected {
			injected = true
			reply := h.liveRuns.Call(context.Background(), j.New("command", "steer", "userId", "user-1", "id", "closing-run", "callId", "late-input", "requestId", "late-input",
				"content", conversations.NormalizeContent("One more detail"), "options", "{}"))
			if reply.Has("error") || objectValue(reply.Get("value")).Get("message") == nil {
				t.Error("the boundary input was not accepted", string(j.Encode(reply)))
			}
		}
		return j.New(), nil
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Late input", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if err := h.liveRuns.BindHost(context.Background(), "native-chat"); err != nil {
		t.Fatal(err)
	}
	reply := h.liveRuns.Call(context.Background(), fields.Copy().Merge(j.New("command", "create", "executionHost", "native-chat", "id", "closing-run", "callId", "create-run")))
	if reply.Has("error") || h.restored {
		t.Fatal("fixture did not leave the cold observation boundary available", string(j.Encode(reply)))
	}
	f := &chatForeground{c: &chatExecutionContext{h: h, ctx: context.Background(), user: "user-1", session: "chat"}, id: "closing-run", host: "native-chat"}
	pending, err := f.callback(j.New("type", "chat-callback", "name", "stop-steering"))
	state, readErr := h.liveRuns.Snapshot("user-1", "closing-run")
	if err != nil || readErr != nil || !injected || pending.Get("steering") != true || state.Get("acceptingSteers") != false || len(values(state.Get("steeringQueue"))) != 1 {
		t.Fatal("accepted input was stranded when foreground admission closed", pending, err, state, readErr)
	}
	drained := h.liveRuns.Call(context.Background(), j.New("command", "drain", "userId", "user-1", "id", "closing-run", "executionHost", "native-chat", "callId", "deliver-late-input"))
	if drained.Has("error") || len(values(drained.Get("value"))) != 1 || !strings.Contains(string(j.Encode(drained.Get("value"))), "One more detail") {
		t.Fatal("accepted boundary input was not deliverable exactly once", string(j.Encode(drained)))
	}
}
