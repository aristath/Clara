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

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestVoiceCommandsAppendDuringCancellationAndCoalesceOneFollowingReply(t *testing.T) {
	var calls atomic.Int64
	firstStarted := make(chan struct{})
	secondInput := make(chan *j.Object, 1)
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, input *j.Object) {
		if calls.Add(1) == 1 {
			close(firstStarted)
			<-r.Context().Done()
			return
		}
		secondInput <- input.Copy()
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Both commands received\"}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Interrupt", "now", 1000)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	gate := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	t.Cleanup(release)
	cleanup := make(chan struct{}, 1)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "release" && objectValue(q.Get("fields")).Get("id") == chatLeaseID(h.chatOwner, "old-run") {
			cleanup <- struct{}{}
			select {
			case <-gate:
			case <-ctx.Done():
				return nil, context.Cause(ctx)
			}
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	if _, err := h.startPersistentChat(ctx, "user-1", "old-run", j.New("sessionId", "chat", "messages", []any{})); err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstStarted:
	case <-ctx.Done():
		t.Fatal("original native reply did not begin")
	}
	delivery := func(id, text string) *j.Object {
		return j.New("target", j.New("sessionId", "chat", "userId", "user-1", "clientId", "client", "mode", "wake"), "utteranceId", id, "text", text)
	}
	if err := h.acceptVoiceCommand(ctx, "user-1", delivery("one", "First command")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-cleanup:
	case <-ctx.Done():
		t.Fatal("voice did not interrupt the original reply")
	}
	if err := h.acceptVoiceCommand(ctx, "user-1", delivery("two", "Second command")); err != nil {
		t.Fatal(err)
	}
	if err := h.acceptVoiceCommand(ctx, "user-1", delivery("empty", " \n\t")); err != nil {
		t.Fatal(err)
	}
	for {
		messages, err := h.conversationRead(fields, "messages")
		if err != nil {
			t.Fatal(err)
		}
		users := 0
		for _, value := range values(messages) {
			if objectValue(value).Get("role") == "user" {
				users++
			}
		}
		if users == 2 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("new utterance was blocked behind cancellation")
		case <-time.After(time.Millisecond):
		}
	}
	if calls.Load() != 1 {
		t.Fatal("following reply began before cancellation cleanup", calls.Load())
	}
	release()
	select {
	case input := <-secondInput:
		text := string(j.Encode(input.Get("messages")))
		if !strings.Contains(text, "First command") || !strings.Contains(text, "Second command") {
			t.Fatal("coalesced reply lost accepted speech", text)
		}
	case <-ctx.Done():
		t.Fatal("following reply did not start after cancellation")
	}
	if err := h.waitChatSession(ctx, "user-1", "chat"); err != nil {
		t.Fatal(err)
	}
	for {
		h.pendingMu.Lock()
		pending := len(h.pending)
		h.pendingMu.Unlock()
		if pending == 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("following reply did not settle")
		case <-time.After(time.Millisecond):
		}
	}
	if calls.Load() != 2 {
		t.Fatal("utterances created multiple following replies", calls.Load())
	}
}
