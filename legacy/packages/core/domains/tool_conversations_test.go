package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestConversationSearchToolUsesExecutionTimezoneAndRoundsHalfScoresUp(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users/user-1/chats")
	for _, fields := range []*j.Object{
		j.New("command", "create", "sessionId", "chat", "name", "Search"),
		j.New("command", "append", "sessionId", "chat", "role", "user", "content", "A literal timezone example", "requestId", "timezone-input"),
	} {
		if _, err := h.conversationState("mutation", fields.Merge(j.New("directory", directory, "userId", "user-1", "now", float64(1719792000000)))); err != nil {
			t.Fatal(err)
		}
	}
	query := "literal"
	for i := range 15 {
		query += " missing" + string(rune('a'+i))
	}
	for zone, date := range map[string]string{"UTC": "2024-07-01 00:00:00", "Europe/Athens": "2024-07-01 03:00:00", "America/Los_Angeles": "2024-06-30 17:00:00"} {
		reply := h.privateCall(j.New("domain", "conversation-tool", "op", "search_previous_chats", "directory", directory, "executionTimeZone", zone, "args", j.New("query", query)))
		result := objectValue(reply.Get("result"))
		text := stringValue(result.Get("text"))
		if reply.Has("error") || !strings.Contains(text, date) || !strings.Contains(text, "similarity 0.063") || contextNumber(objectValue(result.Get("data")).Get("count")) != 1 {
			t.Fatal("search timezone/rounding changed", zone, string(j.Encode(reply)))
		}
	}
}

func TestAcceptedConversationFileEditDoesNotOverwriteNewerHistoryAfterOwnerLoss(t *testing.T) {
	effect := func(_ context.Context, action, _ string, _ any) (any, error) {
		if action != "domainObservations" && action != "conversationChanges" {
			t.Fatal("unexpected physical effect", action)
		}
		return j.New("active", []any{}), nil
	}
	h := New(t.TempDir(), contextApp(t), "user-1", effect)
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users/user-1/chats")
	for _, fields := range []*j.Object{j.New("command", "create", "name", "Original"), j.New("command", "append", "role", "user", "content", "Original discussion", "requestId", "original-input")} {
		if _, err := h.conversationState("mutation", fields.Merge(j.New("directory", directory, "sessionId", "chat", "userId", "user-1", "now", float64(1000)))); err != nil {
			t.Fatal(err)
		}
	}
	read := h.privateCall(j.New("domain", "conversation-tool", "op", "chat_read_file", "directory", directory, "args", j.New("path", "chat.md")))
	value := objectValue(read.Get("result"))
	request := j.New("domain", "conversation-tool", "op", "chat_write_file", "directory", directory, "args", j.New("path", "chat.md", "content", strings.Replace(stringValue(value.Get("text")), "Original discussion", "Corrected discussion", 1), "expected_sha256", objectValue(value.Get("data")).Get("sha256")))
	prepared := h.privateCall(request)
	accepted := h.privateCall(objectValue(prepared.Get("next")))
	next := objectValue(accepted.Get("next"))
	if read.Has("error") || prepared.Has("error") || accepted.Has("error") || next.Get("saved") == nil || next.Get("plan") != nil {
		t.Fatal("file publication not retained", string(j.Encode(accepted)))
	}
	if _, err := h.conversationState("mutation", j.New("directory", directory, "sessionId", "chat", "userId", "user-1", "command", "session-update", "changes", j.New("name", "Newer accepted title"), "now", float64(2000))); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(directory, "chat.md"))
	if err != nil {
		t.Fatal(err)
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", effect)
	t.Cleanup(replacement.Close)
	recovered := finishDomain(replacement, next)
	after, err := os.ReadFile(filepath.Join(directory, "chat.md"))
	if err != nil || recovered.Has("error") || objectValue(recovered.Get("result")).Get("text") != "Conversation file saved." || string(before) != string(after) || !strings.Contains(string(after), "Corrected discussion") || !strings.Contains(string(after), "Newer accepted title") {
		t.Fatal("file reply recovery replayed old publication", string(j.Encode(recovered)), err)
	}
}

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
