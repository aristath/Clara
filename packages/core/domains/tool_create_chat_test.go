package domains

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCreateChatToolRoutesAssistantFirstOpeningsToOnlyTheirAccount(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, user := range []string{"user-1", "user-2", "clara"} {
		args := j.New("title", "  An invitation  ", "message", "  Would you like to discuss this?  ")
		reply := invokeUntilCompleted(t, h, t.Context(), user, "create_chat", args, j.New("callId", user+"-opening", "invocationId", "same-opening"))
		result := objectValue(reply.Get("result"))
		data := objectValue(result.Get("data"))
		target := user
		if user == "clara" {
			target = "user-1"
		}
		if reply.Has("error") || result.Get("ok") != true || data.Get("user_id") != target || !strings.Contains(stringValue(result.Get("text")), "Chat saved") {
			t.Fatal("opening lost account or result", string(j.Encode(reply)))
		}
		directory := filepath.Join(h.root, "users", target, "chats")
		row, err := conversations.Read(directory, stringValue(data.Get("session_id")))
		chat := objectValue(row.Get("chat"))
		messages := values(chat.Get("messages"))
		if err != nil || objectValue(chat.Get("metadata")).Get("name") != "An invitation" || len(messages) != 1 || objectValue(messages[0]).Get("role") != "assistant" || objectValue(messages[0]).Get("state") != "final" || !j.DeepEqual(objectValue(messages[0]).Get("content"), j.New("version", 1, "parts", []any{j.New("type", "text", "text", "Would you like to discuss this?")})) {
			t.Fatal("opening not durable/final/assistant-first", string(j.Encode(row)), err)
		}
		other := "user-2"
		if target == other {
			other = "user-1"
		}
		foreign, err := conversations.Read(filepath.Join(h.root, "users", other, "chats"), stringValue(data.Get("session_id")))
		if err != nil && !os.IsNotExist(err) || foreign != nil {
			t.Fatal("opening crossed account", other, foreign, err)
		}
	}
	if _, err := os.Stat(filepath.Join(h.root, "users/clara/chats")); !os.IsNotExist(err) {
		t.Fatal("generic autonomy opened an internal conversation instead of the receiving account", err)
	}
}

func TestCreateChatToolKeepsGeneratedPreparationAndRejectsInvalidOpeningsOrCollision(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	args := j.New("title", "Opening", "message", "Invitation")
	request := j.New("domain", "conversation-tool", "op", "create_chat", "args", args, "context", j.New())
	prepared := h.privateCall(request)
	next := objectValue(prepared.Get("next"))
	id := stringValue(objectValue(next.Get("plan")).Get("sessionId"))
	if prepared.Has("error") || !regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`).MatchString(id) {
		t.Fatal("generated identity not retained in preparation", string(j.Encode(prepared)))
	}
	directory := filepath.Join(h.root, "users/user-1/chats")
	if row, err := conversations.Read(directory, id); err != nil || row != nil {
		t.Fatal("preparation published opener", row, err)
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", nil)
	t.Cleanup(replacement.Close)
	accepted := finishDomain(replacement, next)
	if accepted.Has("error") || objectValue(objectValue(accepted.Get("result")).Get("data")).Get("session_id") != id {
		t.Fatal("lost preparation changed chat identity", string(j.Encode(accepted)))
	}
	second := finishDomain(replacement, request)
	if second.Has("error") || objectValue(objectValue(second.Get("result")).Get("data")).Get("session_id") == id {
		t.Fatal("independent opening reused prior identity", string(j.Encode(second)))
	}
	for _, invalid := range []*j.Object{j.New("title", " "), j.New("message", " "), j.New("title", strings.Repeat("x", 161)), j.New("message", strings.Repeat("x", 8001))} {
		before, err := conversations.Files(directory)
		if err != nil {
			t.Fatal(err)
		}
		reply := replacement.privateCall(request.Copy().Merge(j.New("args", args.Copy().Merge(invalid))))
		after, err := conversations.Files(directory)
		if err != nil || !reply.Has("error") || !j.DeepEqual(before, after) {
			t.Fatal("invalid opening created a chat", string(j.Encode(reply)), err)
		}
	}
	// The invocation identity is deterministic, but cannot replace an unrelated
	// existing conversation at that path.
	collision := fmt.Sprintf("clara_%x", sha256.Sum256(j.Encode([]any{"user-1", "collision"})))[:38]
	if _, err := replacement.conversationState("mutation", j.New("directory", directory, "command", "create", "userId", "user-1", "sessionId", collision, "name", "Unrelated", "now", float64(1000))); err != nil {
		t.Fatal(err)
	}
	reply := finishDomain(replacement, request.Copy().Merge(j.New("context", j.New("invocationId", "collision"))))
	row, err := conversations.Read(directory, collision)
	if err != nil || !strings.Contains(stringValue(reply.Get("error")), "already in use") || objectValue(objectValue(row.Get("chat")).Get("metadata")).Get("name") != "Unrelated" {
		t.Fatal("collision replaced unrelated conversation", string(j.Encode(reply)), err)
	}
}
