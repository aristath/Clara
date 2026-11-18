package domains

import (
	"os"
	"path/filepath"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAcceptedNoteResultSurvivesStringRepairAndOwnerLossWithoutRestoringOldContent(t *testing.T) {
	directory := t.TempDir()
	app := t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	stringsPath := filepath.Join(app, "data/llm-strings.json")
	if err := os.WriteFile(stringsPath, j.Encode(j.New("strings", j.New())), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	if _, err := h.conversationState("mutation", j.New("command", "create", "directory", directory, "sessionId", "chat", "userId", "user-1", "name", "Chat", "now", float64(1000))); err != nil {
		t.Fatal(err)
	}
	request := j.New("domain", "conversation-tool", "op", "conversation_memory_write", "directory", directory, "callId", "retained-note", "args", j.New("content", "Original accepted note"), "context", j.New("sessionId", "chat"))
	prepared := objectValue(h.privateCall(request).Get("next"))
	accepted := objectValue(h.privateCall(prepared).Get("next"))
	if accepted == nil || accepted.Get("saved") != true || accepted.Has("args") {
		t.Fatal("accepted intent was lost or duplicated", string(j.Encode(accepted)))
	}
	failed := h.privateCall(accepted)
	next := objectValue(failed.Get("next"))
	if failed.Get("error") == nil || next == nil || next.Get("saved") != true {
		t.Fatal(string(j.Encode(failed)))
	}
	changed := h.conversations.Call(j.New("op", "autonomy", "action", "working-memory", "command", "write", "directory", directory, "sessionId", "chat", "content", "A newer accepted note"), nil)
	if objectValue(changed.Get("value")).Get("error") != nil {
		t.Fatal(string(j.Encode(changed)))
	}
	before, err := os.ReadFile(filepath.Join(directory, "chat.md"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stringsPath, j.Encode(j.New("strings", j.New("tool_results.working_memory.saved", "Retained note saved."))), 0600); err != nil {
		t.Fatal(err)
	}
	h2 := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h2.Close)
	recovered := finishDomain(h2, next)
	if recovered.Get("error") != nil || objectValue(recovered.Get("result")).Get("text") != "Retained note saved." {
		t.Fatal(string(j.Encode(recovered)))
	}
	after, err := os.ReadFile(filepath.Join(directory, "chat.md"))
	if err != nil || string(before) != string(after) {
		t.Fatal("render repair restored an obsolete note", err)
	}
}

func TestConversationNotesUseActiveSessionAndKeepAcceptedTextOnInvalidInput(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users/user-1/chats")
	for _, id := range []string{"chat", "other"} {
		if _, err := h.conversationState("mutation", j.New("command", "create", "directory", directory, "sessionId", id, "userId", "user-1", "name", id, "now", float64(1000))); err != nil {
			t.Fatal(err)
		}
	}
	call := func(op string, args, ctx *j.Object) *j.Object {
		t.Helper()
		return finishDomain(h, j.New("domain", "conversation-tool", "op", op, "directory", directory, "args", args, "context", ctx))
	}
	active := j.New("sessionId", "chat")
	if reply := call("conversation_memory_write", j.New("content", "remember"), j.New()); reply.Get("error") == nil {
		t.Fatal("note accepted without active conversation")
	}
	for _, content := range []string{"Old note", "Next: reuse asset-1", ""} {
		if reply := call("conversation_memory_write", j.New("content", content, "session_id", "other"), active); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
		if reply := call("conversation_memory_write", j.New("content", j.New()), active); reply.Get("error") == nil {
			t.Fatal("invalid note replaced accepted text")
		}
		read := call("conversation_memory_read", j.New("offset", "0", "session_id", "other"), active)
		if read.Has("error") || objectValue(read.Get("result")).Get("text") != content {
			t.Fatal("active note changed", string(j.Encode(read)))
		}
		other := call("conversation_memory_read", j.New(), j.New("sessionId", "other"))
		if other.Has("error") || objectValue(other.Get("result")).Get("text") != "" {
			t.Fatal("argument selected another conversation", string(j.Encode(other)))
		}
	}
	if reply := call("conversation_memory_read", j.New("offset", float64(-1)), active); reply.Get("error") == nil {
		t.Fatal("negative paging offset accepted")
	}
}
