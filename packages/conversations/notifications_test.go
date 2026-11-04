package conversations

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNotificationReopensOnlyForPostObservingTheDeletion(t *testing.T) {
	root := t.TempDir()
	c := autonomyClient{t: t}
	post := New("command", "post", "directory", root, "message", "First", "key", "first", "now", 1000)
	c.ok("notification", post)
	row, _ := Read(root, notificationsID)
	post.Set("observed", row.Get("fingerprint"))
	c.ok("mutation", New("directory", root, "sessionId", notificationsID, "command", "delete", "observed", row.Get("fingerprint"), "now", 2000))
	row, _ = Read(root, notificationsID)
	path, _ := Path(root, notificationsID)
	deleted, _ := os.ReadFile(path)
	post.Set("recovering", true)
	if !c.call("notification", post).Has("error") {
		t.Fatal("stale notification replay reopened a deleted conversation")
	}
	unchanged, _ := os.ReadFile(path)
	if string(deleted) != string(unchanged) {
		t.Fatal("stale notification changed deletion receipt")
	}
	post.Merge(New("message", "Second", "key", "second", "now", 3000, "observed", row.Get("fingerprint")))
	c.ok("notification", post)
	row, _ = Read(root, notificationsID)
	chat := obj(row.Get("chat"))
	if len(arr(chat.Get("messages"))) != 1 || displayChatContent(obj(obj(arr(chat.Get("messages"))[0]).Get("content"))) != "Second" || truth(obj(obj(chat.Get("metadata")).Get("meta")).Get("deleted")) {
		t.Fatal("explicit new notification could not reopen its system channel")
	}
}

func TestNotificationRegistrySelectionAndBinding(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	history := filepath.Join(root, "chats")
	post := New("command", "post", "directory", history, "message", " A note ", "key", "one", "now", "1700000000000", "readToken", "receipt")
	receipt := obj(c.ok("notification", post))
	id := receipt.Get("messageId")
	document, err := Read(history, notificationsID)
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(clone(document.Get("chat")))
	chat.Set("messages", append(arr(chat.Get("messages")), New("id", 100, "session_id", notificationsID, "role", "user", "content", New("version", 1, "parts", []any{New("type", "text", "text", "Reply")}), "created_at", 1700000000000., "state", "final", "finalized_at", 1700000000000.)))
	if _, err = Write(history, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	registration := New("command", "register", "directory", root, "chatDirectory", history, "userId", "user-1", "cookie", "user-1.1800000000000.test", "profiles", []any{root}, "input", New("id", "fixture_installation_1234", "fid", "fixture_firebase_installation", "platform", "web", "userId", "user-1"))
	subscription := obj(c.ok("notification", registration))
	if num(subscription.Get("afterId")) != 100 {
		t.Fatalf("registration ignored user replies: %s", Encode(subscription))
	}
	info, err := os.Stat(filepath.Join(root, "push.json"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("private registry: %v %v", info, err)
	}
	if !pushActive(subscription, New("now", 1700000000000.)) {
		t.Fatal("browser prematurely expired")
	}
	if pushActive(subscription, New("now", 1800000000000.)) {
		t.Fatal("expired browser active")
	}
	device := New("id", 1, "user", "user-1", "binding", autonomyHash("original"), "revoked", false)
	bound := subscription.Copy().Without("expiresAt").Merge(New("deviceId", 1, "binding", autonomyHash("original")))
	context := New("userId", "user-1", "now", 1700000000000., "devices", []any{device})
	if !pushActive(bound, context) {
		t.Fatal("valid device inactive")
	}
	device.Set("binding", autonomyHash("rotated"))
	if pushActive(bound, context) {
		t.Fatal("rotated credential active")
	}
	device.Set("binding", autonomyHash("original"))
	device.Set("revoked", true)
	if pushActive(bound, context) {
		t.Fatal("revoked device active")
	}
	if len(arr(c.ok("notification", New("command", "recent", "directory", history)))) != 1 || num(id) != 1 {
		t.Fatal("recent included user replies")
	}
}
func TestNotificationDisplayTextRetainsReasoningAndMediaLabels(t *testing.T) {
	content := New("parts", []any{New("type", "text", "text", "<think>literal</think>\nAnswer"), New("type", "tool_call"), New("type", "external_context"), New("type", "image", "alt", "A cat", "filename", "cat.png"), New("type", "audio", "filename", "note.wav"), New("type", "video", "filename", "clip.mp4")})
	if got := displayChatText(content); got != "<think>literal</think>\nAnswer\n[Image: A cat]\n[Audio: note.wav]\n[Video: clip.mp4]" {
		t.Fatal(got)
	}
}
func TestNotificationDamagedNumericFieldsAreNotGuessed(t *testing.T) {
	base := New("id", "one", "fid", "firebase", "binding", "session", "platform", "web", "afterId", 0, "failures", 0, "retryAt", 0)
	for _, bad := range []any{nil, false, New(), []any{}, "", "unknown", -1, 1.5} {
		row := base.Copy()
		row.Set("afterId", bad)
		if pushSubscription(row) != nil {
			t.Fatalf("ambiguous cursor accepted: %s", Encode(row))
		}
	}
	row := base.Copy()
	row.Set("afterId", "3")
	row.Set("extra", "retained")
	normalized := pushSubscription(row)
	if num(normalized.Get("afterId")) != 3 || normalized.Get("extra") != "retained" || row.Get("afterId") != "3" {
		t.Fatal("normalization damaged source")
	}
}
