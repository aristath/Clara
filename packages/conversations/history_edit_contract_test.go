package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestHistoryReplacementRetainsOriginalIdentityReactionsReceiptsAndNewerContent(t *testing.T) {
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	c.ok("mutation", mutationFrame(t, root, "reaction").Merge(New("messageId", 1, "type", "heart")))
	c.ok("mutation", mutationFrame(t, root, "append").Merge(New("role", "assistant", "content", "Rendering", "requestId", "original-reply")))
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	retained := arr(j.Clone(obj(row.Get("chat")).Get("messages")))
	c.ok("mutation", mutationFrame(t, root, "append").Merge(New("role", "user", "content", "Later question", "requestId", "later")))
	row, err = Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	messages := arr(chat.Get("messages"))
	last := obj(messages[2]).Get("id")
	obj(messages[1]).Set("content", NormalizeContent("Rendering\nA newer result"))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	c.ok("mutation", mutationFrame(t, root, "replace").Merge(New("messages", retained, "expectedLastMessageId", last, "intentId", "retain-original")))
	row, err = Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	messages = arr(obj(row.Get("chat")).Get("messages"))
	if len(messages) != 2 || !j.DeepEqual(messages[0], retained[0]) || obj(messages[1]).Get("id") != obj(retained[1]).Get("id") || obj(messages[1]).Get("request_id") != "original-reply" || !j.DeepEqual(obj(messages[1]).Get("content"), NormalizeContent("Rendering\nA newer result")) {
		t.Fatal("retained prefix lost metadata or newer result", string(Encode(messages)))
	}
	original := chatRunTestBytes(t, root)
	for _, fields := range []*Object{
		New("expectedLastMessageId", last, "messages", retained),
		New("messages", []any{New("id", 99999, "role", "user", "content", "Foreign")}),
	} {
		q := mutationFrame(t, root, "replace").Merge(fields).Merge(New("intentId", "rejected"))
		if !c.call("mutation", q).Has("error") || string(original) != string(chatRunTestBytes(t, root)) {
			t.Fatal("stale or foreign retained ID changed history")
		}
	}
	first := j.Clone(messages[0])
	lastID := obj(messages[1]).Get("id")
	c.ok("mutation", mutationFrame(t, root, "replace").Merge(New("messages", []any{New("role", "user", "content", obj(first).Get("content")), New("role", "user", "content", "Changed")}, "intentId", "legacy-prefix")))
	row, err = Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	messages = arr(obj(row.Get("chat")).Get("messages"))
	if len(messages) != 2 || !j.DeepEqual(messages[0], first) || num(obj(messages[1]).Get("id")) <= num(lastID) {
		t.Fatal("ID-less equivalent prefix lost identity or reused changed ID", string(Encode(messages)))
	}
}
