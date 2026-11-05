package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDeletedFirstSendReplaysWithoutKeepingContentOrAFile(t *testing.T) {
	root := t.TempDir()
	c := autonomyClient{t: t}
	request := New("command", "accept", "directory", root, "requestId", "lost-first-send", "content", `{"version":1,"parts":[{"type":"text","text":"Private accepted input"}]}`, "options", `{"agentId":"Private selected agent"}`, "now", 1000)
	receipt := obj(c.ok("queue", request))
	id := str(receipt.Get("session_id"))
	target := obj(obj(c.ok("mutation", New("directory", root, "sessionId", id, "command", "history-target", "deleting", true))).Get("value"))
	prepared := obj(clone(c.guard))
	deletion := New("directory", root, "sessionId", id, "command", "delete", "now", 2000).Merge(target)
	c.ok("mutation", deletion)
	// Even a lost unlink reply has already transferred the compact queue
	// observations to Core before any file is removed.
	fresh := autonomyClient{t: t, guard: prepared}
	deletion.Set("recovering", true)
	fresh.ok("mutation", deletion)
	replayed := obj(fresh.ok("queue", request))
	if replayed.Get("id") != receipt.Get("id") || replayed.Get("session_id") != id || replayed.Get("status") != "done" {
		t.Fatal("discarded request created another chat")
	}
	guard := string(Encode(fresh.guard))
	if strings.Contains(guard, "Private accepted input") || strings.Contains(guard, "Private selected agent") {
		t.Fatal("deletion retained private content/options")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".md") {
			t.Fatal("deleted chat file was recreated")
		}
	}
}

func TestPhysicalDeletionRecoversWithoutAFileOrWorkerReceipt(t *testing.T) {
	for _, archived := range []bool{false, true} {
		root := chatRunTestRoot(t)
		row, _ := Read(root, "chat")
		chat := obj(row.Get("chat"))
		if archived {
			obj(chat.Get("metadata")).Set("archived_at", 10000)
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
		}
		path, err := Path(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		q := mutationFrame(t, root, "delete").Merge(New("deletionPath", path))
		c := autonomyClient{t: t}
		if obj(c.ok("mutation", q)).Get("value") != true {
			t.Fatal("delete failed")
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("chat file remains")
		}
		// Simulate losing the unlink reply along with the calculation worker.
		fresh := autonomyClient{t: t}
		q.Set("recovering", true)
		if obj(fresh.ok("mutation", q)).Get("value") != true {
			t.Fatal("lost reply did not reconcile")
		}
		late := New("directory", root, "sessionId", "chat", "command", "create", "name", "Stale creation", "now", 1000, "recovering", true)
		if !fresh.call("mutation", late).Has("error") {
			t.Fatal("late create recreated deleted chat")
		}
		for _, dir := range []string{root, filepath.Join(root, "archived"), filepath.Join(root, "workers")} {
			if _, err := os.Stat(filepath.Join(dir, "chat.md")); !os.IsNotExist(err) {
				t.Fatal("deletion created a replacement file")
			}
		}
	}
}
