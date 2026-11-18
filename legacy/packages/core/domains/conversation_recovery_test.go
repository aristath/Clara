package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestStartupRecoveryReplaysLostPublicationWithoutRewritingTheRecoveredChat(t *testing.T) {
	h := settingsApplication(t, nil)
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "userId", "user-1", "sessionId", "chat", "name", "Recovered conversation")
	if _, err := h.conversationMutation(t.Context(), "user-1", fields, "create"); err != nil {
		t.Fatal(err)
	}
	created, err := h.conversationState("chatRun", fields.Copy().Merge(j.New("command", "create", "runId", "orphan", "now", 10000)))
	if err != nil {
		t.Fatal(err)
	}
	frame := objectValue(created)
	if _, err := h.conversationState("chatRun", fields.Copy().Merge(j.New("command", "flush", "runId", "orphan", "rootMessageId", frame.Get("messageId"), "messageId", frame.Get("messageId"), "messageCreatedAt", frame.Get("createdAt"), "contentHash", frame.Get("contentHash"), "now", 10000, "events", []any{j.New("type", "text", "text", "Original saved partial")}))); err != nil {
		t.Fatal(err)
	}
	original := h.conversations.Checkpoint()
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "domainObservations" {
			t.Errorf("Recovery delegated to %s", action)
		}
		if objectValue(objectValue(args).Get("pending")).Get("saved") != nil {
			return nil, errors.New("controlled lost result retention")
		}
		return nil, nil
	}
	intent := j.New("domain", "conversation-write", "op", "publish", "user", "user-1", "callId", "original-recovery", "request", fields.Copy().Merge(j.New("command", "recover", "now", 12000)))
	if reply := h.conversationWrite(intent); reply.Get("next") == nil {
		t.Fatal("Lost publication was not retained", reply)
	}
	path := filepath.Join(stringValue(fields.Get("directory")), "chat.md")
	accepted, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// Lose Core's local result and restore only the preceding observations and
	// original intent. The existing continuation must discover the accepted write.
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action != "domainObservations" {
			t.Errorf("Recovery delegated to %s", action)
		}
		return nil, nil
	})
	defer replacement.Close()
	replacement.conversations.Observe(original)
	reply := replacement.conversationWrite(intent.Copy().Merge(j.New("recovering", true)))
	if reply.Has("error") || reply.Get("next") != nil || len(values(objectValue(reply.Get("result")).Get("changed"))) != 1 {
		t.Fatal("Original recovery was not resumed", reply)
	}
	current, err := os.ReadFile(path)
	if err != nil || string(current) != string(accepted) {
		t.Fatal("Publication retry rewrote accepted history", err)
	}
	count := 0
	for _, value := range replacement.activity.recent("user-1", 0) {
		if objectValue(value).Get("type") == "chat.read-state.updated" {
			count++
		}
	}
	if count != 1 {
		t.Fatal("Recovered read-state publication was lost", count)
	}
}
