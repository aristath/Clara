package conversations

import (
	"os"
	"path/filepath"
	"testing"
)

func TestKnownConversationReadSurvivesReplacementAndCanonicalDeletion(t *testing.T) {
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	fields := New("directory", root, "id", "chat", "command", "available", "locked", false)
	if c.ok("follow-up", fields) != true {
		t.Fatal("Fixture is not a foreground chat")
	}
	path := filepath.Join(root, "chat.md")
	if err := os.Rename(path, path+"-held"); err != nil {
		t.Fatal(err)
	}
	fresh := autonomyClient{t: t, guard: obj(clone(c.guard))}
	lost := fresh.call("follow-up", fields)
	if lost.Get("storage") != true {
		t.Fatal("Known missing file became an unavailable-chat denial", string(Encode(lost)))
	}
	if err := os.Rename(path+"-held", path); err != nil {
		t.Fatal(err)
	}
	if fresh.ok("follow-up", fields) != true {
		t.Fatal("Source did not recover")
	}
	fresh.ok("mutation", mutationFrame(t, root, "delete"))
	if fresh.ok("follow-up", fields) != false {
		t.Fatal("Canonical deletion did not remain authoritative")
	}
}

func TestKnownTopicReadAndListWaitForRepairButAllowCanonicalDeletion(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	path := filepath.Join(root, "garden.md")
	if err := os.WriteFile(path, []byte("Original"), 0600); err != nil {
		t.Fatal(err)
	}
	fields := New("directory", root, "name", "garden.md")
	if c.ok("topic", fields.Copy().Merge(New("command", "read"))) != "Original" {
		t.Fatal("Original topic missing")
	}
	if err := os.Rename(path, path+"-held"); err != nil {
		t.Fatal(err)
	}
	fresh := autonomyClient{t: t, guard: obj(clone(c.guard))}
	for _, command := range []string{"read", "list", "prepare"} {
		reply := fresh.call("topic", fields.Copy().Merge(New("command", command, "mutation", "write", "create", true)))
		if reply.Get("storage") != true {
			t.Fatal("Known topic was replaced by absence", string(Encode(reply)))
		}
	}
	if err := os.Rename(path+"-held", path); err != nil {
		t.Fatal(err)
	}
	before := fresh.ok("topic", fields.Copy().Merge(New("command", "prepare", "mutation", "delete")))
	if fresh.ok("topic", fields.Copy().Merge(New("command", "delete", "before", before))) != true {
		t.Fatal("Deletion failed")
	}
	if fresh.ok("topic", fields.Copy().Merge(New("command", "read"))) != nil {
		t.Fatal("Deleted topic returned")
	}
	if len(arr(fresh.ok("topic", fields.Copy().Merge(New("command", "list"))))) != 0 {
		t.Fatal("Deleted topic still listed")
	}
}

func TestLostTopicWriteReplyCannotReviveACanonicalDeletion(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	fields := New("directory", root, "name", "garden.md")
	before := c.ok("topic", fields.Copy().Merge(New("command", "prepare", "mutation", "write", "create", true)))
	write := fields.Copy().Merge(New("command", "write", "content", "Accepted", "create", true, "before", before, "recovering", true))
	c.ok("topic", write)
	removeBefore := c.ok("topic", fields.Copy().Merge(New("command", "prepare", "mutation", "delete")))
	c.ok("topic", fields.Copy().Merge(New("command", "delete", "before", removeBefore)))
	fresh := autonomyClient{t: t, guard: obj(clone(c.guard))}
	if fresh.call("topic", write).Get("error") == nil {
		t.Fatal("Old accepted write revived a deleted topic")
	}
	if _, err := os.Stat(filepath.Join(root, "garden.md")); !os.IsNotExist(err) {
		t.Fatal("Topic was recreated", err)
	}
	// The next explicitly prepared create observes that deletion and is allowed.
	next := fresh.ok("topic", fields.Copy().Merge(New("command", "prepare", "mutation", "write", "create", true)))
	fresh.ok("topic", fields.Copy().Merge(New("command", "write", "content", "New explicit topic", "create", true, "before", next, "recovering", true)))
	if fresh.ok("topic", fields.Copy().Merge(New("command", "read"))) != "New explicit topic" {
		t.Fatal("New explicit topic did not work")
	}
}
