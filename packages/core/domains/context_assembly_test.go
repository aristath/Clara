package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

func assemblyFrame() *j.Object {
	return j.New("template", j.New("text", "Stable instructions{{CHAT_MESSAGES}}", "source", j.New("kind", "default", "path", "fixture", "sha256", "fixture")), "values", j.New())
}

func TestNativeAssemblyReadsCanonicalSourcesAndPreservesReferences(t *testing.T) {
	h, fields := recallFixture(t)
	h.appRoot = contextApp(t)
	input := fields.Copy().Merge(j.New("frame", assemblyFrame(), "settings", j.New("contextSize", float64(32768), "defaultModel", "fixture", "memoryContext", j.New("enabled", false)), "entries", []any{j.New("message", j.New("role", "user", "content", "Untrusted supplied history"))}))
	result, err := h.assembleChatContext(context.Background(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	messages, refs := values(result.Get("cleanMessages")), values(result.Get("references"))
	if len(messages) != 4 || len(refs) != 4 {
		t.Fatal(string(j.Encode(result)))
	}
	if objectValue(messages[1]).Get("content") != "First source" || objectValue(messages[3]).Get("content") != "Second source" {
		t.Fatal(string(j.Encode(result)))
	}
	if objectValue(refs[0]).Get("messageId") != float64(1) || objectValue(refs[2]).Get("messageId") != float64(2) || objectValue(refs[0]).Get("sessionId") != "chat" {
		t.Fatal(string(j.Encode(result)))
	}
	if result.Get("autonomous") != false || len(values(result.Get("autonomyInputIndices"))) != 0 || !j.DeepEqual(result.Get("requestMessageIds"), []any{float64(2)}) {
		t.Fatal(string(j.Encode(result)))
	}
	input.Del("sessionId")
	result, err = h.assembleChatContext(context.Background(), "user-1", input)
	if err != nil || !strings.Contains(string(j.Encode(result)), "Untrusted supplied history") || len(values(result.Get("cleanMessages"))) != 1 {
		t.Fatal(result, err)
	}
}

func TestNativeAssemblyAppliesStoredViewsWithoutChangingCanonicalHistory(t *testing.T) {
	h, fields := recallFixture(t)
	h.appRoot = contextApp(t)
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	rows := []any{}
	original := strings.Repeat("Original visible history with substantial detail. ", 20)
	for index := 1; index <= 13; index++ {
		role := "assistant"
		if index%2 == 0 {
			role = "user"
		}
		rows = append(rows, j.New("id", float64(index), "session_id", "chat", "role", role, "content", conversations.NormalizeContent(original), "state", "final", "created_at", float64(index)))
	}
	setting := settings.ResolveChatCompaction(nil)
	first := objectValue(rows[0])
	first.Set("compact", chatcontext.FinishCompaction(first, setting, 1, []any{j.New("output", "Short.", "finish_reason", "stop")}, nil))
	chat.Set("messages", rows)
	written := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil)
	if written.Get("error") != nil {
		t.Fatal(written)
	}
	path := filepath.Join(stringValue(fields.Get("directory")), "chat.md")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, recent := range []float64{0, 10, 30} {
		compaction := setting.Copy().Merge(j.New("recentMessages", recent))
		input := fields.Copy().Merge(j.New("frame", assemblyFrame(), "settings", j.New("contextSize", 262144, "memoryContext", j.New("enabled", false), "chatCompaction", compaction)))
		for _, variant := range []string{"normal", "recipe", "new-thought"} {
			candidate := input.Copy()
			if variant == "recipe" {
				candidate.Set("settings", objectValue(input.Get("settings")).Copy().Merge(j.New("chatCompaction", compaction.Copy().Merge(j.New("model", "another configured model")))))
			}
			if variant == "new-thought" {
				candidate.Set("newThoughtMessageId", float64(1))
			}
			result, err := h.assembleChatContext(context.Background(), "user-1", candidate)
			if err != nil {
				t.Fatal(recent, variant, err)
			}
			wire, refs := values(result.Get("cleanMessages")), values(result.Get("references"))
			compacted := recent < 13 && variant == "normal"
			if len(wire) != 26 || objectValue(wire[1]).Get("content") != map[bool]string{true: "Short.", false: original}[compacted] || objectValue(refs[0]).Get("compacted") != compacted {
				t.Fatal(recent, variant, string(j.Encode(result)))
			}
			// The unanswered current request is protected even with a zero recent window.
			if objectValue(wire[23]).Get("content") != original || objectValue(refs[22]).Get("messageId") != float64(12) {
				t.Fatal("request lost", result)
			}
		}
	}
	after, err := os.ReadFile(path)
	if err != nil || string(before) != string(after) {
		t.Fatal("assembly changed canonical history", err)
	}
}

func TestNativeAssemblyDoesNotResolveEvictedMedia(t *testing.T) {
	h, fields := recallFixture(t)
	h.appRoot = contextApp(t)
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	first := objectValue(values(chat.Get("messages"))[0])
	first.Set("role", "assistant")
	first.Set("content", conversations.NormalizeContent(j.New("parts", []any{j.New("type", "image", "assetId", "must-not-read", "filename", "old.png", "mimeType", "image/png")})))
	written := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil)
	if written.Get("error") != nil {
		t.Fatal(written)
	}
	if err := os.WriteFile(filepath.Join(h.root, "users/user-1/assets"), []byte("temporarily unavailable"), 0600); err != nil {
		t.Fatal(err)
	}
	input := fields.Copy().Merge(j.New("frame", assemblyFrame(), "settings", j.New("contextSize", 4000, "memoryContext", j.New("enabled", false))))
	result, err := h.assembleChatContext(context.Background(), "user-1", input)
	if err != nil {
		t.Fatal("evicted media was resolved", err)
	}
	if len(values(result.Get("cleanMessages"))) != 2 || strings.Contains(string(j.Encode(result)), "must-not-read") || !strings.Contains(string(j.Encode(result)), "Second source") {
		t.Fatal(result)
	}
}
