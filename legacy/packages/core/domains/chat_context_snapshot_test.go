package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSentContextUsesRetainedNativeLifetimeWithoutChangingHistory(t *testing.T) {
	h, provider := nativeAutomationFixture(t)
	seedThinkingChat(t, h, "user-1", "chat", j.New(), 1000)
	directory := filepath.Join(h.root, "users", "user-1", "chats")
	path := filepath.Join(directory, "chat.md")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	fields := j.New("directory", directory, "sessionId", "chat")
	snapshot := j.New("source", "sent", "capturedAt", float64(100), "runId", "original", "requestIndex", float64(1), "request", j.New("model", "configured", "messages", []any{j.New("role", "user", "content", "Original α🐾")}))
	objectValue(snapshot.Get("request")).Set("messages", []any{j.New("role", "system", "content", "SOUL\n<fixture>\nPresence"), j.New("role", "tool", "content", strings.Repeat("detail ", 100000))})
	if _, err := h.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "save", "snapshot", snapshot))); err != nil {
		t.Fatal(err)
	}
	// Replacing Core loses its own memory; the native effect lifetime retains
	// only this latest inspection request, without writing another archive.
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	defer replacement.Close()
	read := func() any {
		t.Helper()
		value, err := replacement.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "read")))
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	if value := read(); !j.DeepEqual(value, snapshot) {
		t.Fatal("Core replacement discarded its actual request", value)
	}
	objectValue(read()).Set("runId", "mutated-copy")
	if objectValue(read()).Get("runId") != "original" {
		t.Fatal("Caller mutated the retained request")
	}
	message := j.New("id", float64(1), "role", "user", "state", "final", "content", conversations.NormalizeContent("Original"))
	streaming := j.New("id", float64(2), "role", "assistant", "state", "streaming", "content", conversations.NormalizeContent("Partial"))
	invalidate := func(previous, current []any) {
		t.Helper()
		if _, err := replacement.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "invalidate", "previous", previous, "current", current))); err != nil {
			t.Fatal(err)
		}
	}
	invalidate([]any{message, streaming}, []any{message, streaming.Copy().Merge(j.New("state", "final", "content", conversations.NormalizeContent("Final answer")))})
	if read() == nil {
		t.Fatal("Finalizing new assistant output removed the historical request")
	}
	invalidate([]any{message}, []any{message.Copy().Merge(j.New("content", conversations.NormalizeContent("Edited")))})
	if read() != nil {
		t.Fatal("An edited final source kept its obsolete request")
	}
	for _, current := range [][]any{nil, {}, {streaming}} {
		if _, err := replacement.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "save", "snapshot", snapshot))); err != nil {
			t.Fatal(err)
		}
		invalidate([]any{message, streaming}, current)
		if read() != nil {
			t.Fatal("removed finalized source retained historical request", current)
		}
	}
	if _, err := replacement.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "save", "snapshot", snapshot.Copy().Merge(j.New("requestIndex", float64(2)))))); err != nil || objectValue(read()).Get("requestIndex") != float64(2) {
		t.Fatal("latest inspection request was not replaced", err)
	}
	if _, err := replacement.contextSnapshot(t.Context(), fields.Copy().Merge(j.New("command", "remove"))); err != nil || read() != nil {
		t.Fatal("explicit removal retained obsolete request", err)
	}
	if _, err := os.Stat(filepath.Join(directory, ".context")); !os.IsNotExist(err) {
		t.Fatal("inspection created another persisted store", err)
	}
	after, err := os.ReadFile(path)
	if err != nil || string(before) != string(after) {
		t.Fatal("Inspection modified canonical history", err)
	}
}
