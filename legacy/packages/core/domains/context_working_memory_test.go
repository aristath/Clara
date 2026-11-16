package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestContextWorkingMemoryRetainsReadableNoteAndRecovers(t *testing.T) {
	h, input := recallFixture(t)
	row := h.conversations.Call(j.New("op", "read", "directory", input.Get("directory"), "id", input.Get("sessionId")), nil)
	chatBefore := objectValue(objectValue(row.Get("value")).Get("chat"))
	meta := objectValue(objectValue(chatBefore.Get("metadata")).Get("meta"))
	meta.Set("related_memories", []any{j.New("id", "unchanged metadata")})
	written := h.conversations.Call(j.New("op", "write", "directory", input.Get("directory"), "chat", chatBefore), nil)
	if written.Get("error") != nil {
		t.Fatal(written)
	}
	text := strings.Repeat("😀 finished scene; ", 100)
	if _, err := h.conversationState("working-memory", input.Copy().Merge(j.New("command", "write", "content", text))); err != nil {
		t.Fatal(err)
	}
	input.Set("maxBytes", float64(512))
	value, err := h.contextWorkingMemory("user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	loaded := objectValue(value)
	encoded := stringValue(loaded.Get("value"))
	if !strings.Contains(encoded, `"truncated":true`) || strings.Contains(encoded, "�") || !strings.Contains(encoded, "continuation_offset") {
		t.Fatal(encoded)
	}
	input.Set("state", loaded.Get("state"))
	path := filepath.Join(stringValue(input.Get("directory")), "chat.md")
	if err := os.Rename(path, path+".unavailable"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	value, err = h.contextWorkingMemory("user-1", input)
	if err != nil || objectValue(value).Get("value") != encoded {
		t.Fatal(value, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".unavailable", path); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("working-memory", input.Copy().Merge(j.New("command", "write", "content", "Repaired note"))); err != nil {
		t.Fatal(err)
	}
	value, err = h.contextWorkingMemory("user-1", input)
	if err != nil || !strings.Contains(stringValue(objectValue(value).Get("value")), "Repaired note") {
		t.Fatal(value, err)
	}
	input.Set("scope", j.New("profile", "chat", "settings", j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New("conversation_memory_read", "deny")))))))
	value, err = h.contextWorkingMemory("user-1", input)
	if err != nil || objectValue(value).Get("value") != "" {
		t.Fatal("denied note exposed", value, err)
	}
	chat, err := h.contextDocument(input)
	if err != nil || len(values(chat.Get("messages"))) != 2 || chat.Get("note") != "Repaired note" || !j.DeepEqual(objectValue(objectValue(chat.Get("metadata")).Get("meta")).Get("related_memories"), meta.Get("related_memories")) {
		t.Fatal("note changed transcript", chat, err)
	}
}
