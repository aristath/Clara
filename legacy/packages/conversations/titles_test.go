package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"testing"
)

func TestTitleSelectionWaitsForSubjectAndKeepsCompactFallback(t *testing.T) {
	root := chatRunTestRoot(t)
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	chat.Set("messages", []any{})
	obj(chat.Get("metadata")).Merge(New("name", "New chat", "name_source", "pending"))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	appendMessage := func(text string) {
		t.Helper()
		c.ok("mutation", mutationFrame(t, root, "append").Merge(New("role", "user", "content", text, "requestId", text, "fallbackTitle", true)))
	}
	appendMessage("Hey Clara!")
	opening := obj(c.ok("mutation", mutationFrame(t, root, "title-input")))
	if opening.Get("value") != nil {
		t.Fatal("greeting requested generated title", string(Encode(opening)))
	}
	appendMessage("I need to set a budget for the kitchen renovation")
	opening = obj(c.ok("mutation", mutationFrame(t, root, "title-input")))
	if opening.Get("value") == nil {
		t.Fatal("subject did not request title", string(Encode(opening)))
	}
	generated := obj(c.ok("mutation", mutationFrame(t, root, "title-generated").Merge(New("text", `### Chat title: "Kitchen Renovation Budget"`))))
	if generated.Get("value") != "Kitchen Renovation Budget" {
		t.Fatal(string(Encode(generated)))
	}
	if len(j.CodeUnits(fallbackChatTitle(strings.Repeat("A very long request ", 10)))) > 72 {
		t.Fatal("fallback title exceeded existing display limit")
	}
}
