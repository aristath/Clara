package domains

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestConversationFileToolRendersEditableArgumentDiagnosticsAfterTargetChecks(t *testing.T) {
	directory := t.TempDir()
	app := t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/llm-strings.json"), j.Encode(j.New("strings", j.New("tool_errors.finite_number_required", "Repair {{field}} before continuing."))), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	if _, err := h.conversationState("mutation", j.New("command", "create", "directory", directory, "sessionId", "chat", "userId", "user-1", "name", "Chat", "now", float64(1000))); err != nil {
		t.Fatal(err)
	}
	call := func(path string) *j.Object {
		return h.privateCall(j.New("domain", "conversation-tool", "op", "chat_read_file", "directory", directory, "args", j.New("path", path, "offset", "invalid")))
	}
	if reply := call("missing.md"); reply.Get("error") != "Conversation not found" {
		t.Fatal("argument rendering changed target validation order", string(j.Encode(reply)))
	}
	if reply := call("chat.md"); reply.Get("error") != "Repair offset before continuing." {
		t.Fatal("native argument diagnostics ignored editable strings", string(j.Encode(reply)))
	}
}
