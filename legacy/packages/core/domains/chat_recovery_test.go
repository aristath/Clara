package domains

import (
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestUnchangedChatRecoveryDoesNotWakeItsOwnQueue(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	queue := &chatQueue{h: h, ctx: h.done, users: []string{"user-1"}, wake: make(chan struct{}, 1)}
	h.chatQueue = queue
	defer func() { h.chatQueue = nil; h.Close() }()
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat")
	if err := h.publishChatRecovery("user-1", fields, j.New("changed", []any{})); err != nil {
		t.Fatal(err)
	}
	intent := j.New("user", "user-1", "callId", "empty-recovery", "request", fields.Copy().Merge(j.New("command", "recover", "now", 1)))
	if reply := h.conversationWrite(intent); reply.Has("error") || reply.Has("next") {
		t.Fatal(reply)
	}
	if len(queue.wake) != 0 {
		t.Fatal("Unchanged recovery created a dispatcher wake loop")
	}
}
