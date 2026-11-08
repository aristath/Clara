package domains

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeForegroundDeliversSteerAcceptedDuringContextPreparationOnce(t *testing.T) {
	var mu sync.Mutex
	requests := []any{}
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		mu.Lock()
		requests = append(requests, j.Clone(input))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Prepared answer.\"}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Preparation steer", "now", float64(1000))
	for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "user", "content", "Original request", "requestId", "original")} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
			t.Fatal(err)
		}
	}
	original := h.effect
	var injected sync.Once
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "acquire" {
			injected.Do(func() {
				reply := h.liveRuns.Call(ctx, j.New("command", "steer", "userId", user, "id", "preparation-run", "callId", "preparation-steer", "requestId", "preparation-steer", "content", "Correction during preparation", "options", "{}"))
				if reply.Has("error") {
					t.Error(string(j.Encode(reply)))
				}
			})
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := h.startPersistentChat(ctx, "user-1", "preparation-run", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Original request")})); err != nil {
		t.Fatal(err)
	}
	if err := h.waitChatRun(ctx, "user-1", "preparation-run"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 1 || strings.Count(string(j.Encode(objectValue(requests[0]).Get("messages"))), "Correction during preparation") != 1 {
		t.Fatal("accepted initial steer was lost or duplicated in provider input", string(j.Encode(requests)))
	}
	state, err := h.liveRuns.Snapshot("user-1", "preparation-run")
	if err != nil || state.Get("status") != "done" || len(values(state.Get("steeringQueue"))) != 0 {
		t.Fatal("initial steer did not settle", state, err)
	}
}

func TestNativeForegroundProtectsEverySteerAlreadyReadDuringPreparation(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("preparation must not invoke a model") })
	ctx := context.Background()
	if _, err := h.chatExecutionOwner(ctx, "user-1", j.New()); err != nil {
		t.Fatal(err)
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Protected corrections", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if reply := h.liveRuns.Call(ctx, fields.Copy().Merge(j.New("command", "create", "id", "prepared-steers", "callId", "prepared-steers", "executionHost", h.chatOwner))); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	for _, text := range []string{"First correction", "Second correction"} {
		if reply := h.liveRuns.Call(ctx, j.New("command", "steer", "userId", "user-1", "id", "prepared-steers", "callId", text, "requestId", text, "content", text, "options", "{}")); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	c, err := h.prepareChatContext(ctx, "user-1", j.New("sessionId", "chat", "messages", []any{}), "prepared-steers")
	if err != nil {
		t.Fatal(err)
	}
	defer c.exposure.close()
	f := &chatForeground{c: c, id: "prepared-steers", host: h.chatOwner, messages: newChatMessages(c)}
	for _, name := range []string{"step", "steer"} {
		if _, err := f.callback(j.New("type", "chat-callback", "name", name, "data", j.New())); err != nil {
			t.Fatal(err)
		}
	}
	for _, text := range []string{"First correction", "Second correction"} {
		if strings.Count(string(j.Encode(f.messages.current)), text) != 1 || strings.Count(string(j.Encode(f.messages.active)), text) != 1 {
			t.Fatal("accepted correction must occur once and remain protected from context eviction", text, string(j.Encode(f.messages.current)), string(j.Encode(f.messages.active)))
		}
	}
}
