package conversations

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDirectoryRecoveryProtectsLiveRunsAndRetriesOnlyDamagedRecords(t *testing.T) {
	h, root := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "text", "text", "Accepted live answer", "callId", "text")
	liveCall(t, h, "begin", "callId", "flush")
	active := chatRunTestBytes(t, root)
	c := autonomyClient{t: t}
	orphan := testChat()
	obj(orphan.Get("metadata")).Set("id", "orphan")
	orphan.Set("messages", []any{})
	if _, err := Write(root, orphan, true, "", ""); err != nil {
		t.Fatal(err)
	}
	c.ok("chatRun", New("command", "create", "directory", root, "sessionId", "orphan", "runId", "orphan-run", "now", 10000))
	saved, err := os.ReadFile(filepath.Join(root, "orphan.md"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "orphan.md"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := h.RecoverDirectory("user-1", root, nil)
	if err != nil || len(arr(result.Get("diagnostics"))) != 1 || string(chatRunTestBytes(t, root)) != string(active) {
		t.Fatal("Recovery lost live work or damaged-record isolation", result, err)
	}
	if err := os.WriteFile(filepath.Join(root, "orphan.md"), saved, 0600); err != nil {
		t.Fatal(err)
	}
	result, err = h.RecoverDirectory("user-1", root, nil)
	if err != nil || len(arr(result.Get("diagnostics"))) != 0 || len(arr(result.Get("changed"))) != 1 {
		t.Fatal("Repaired record was not recovered", result, err)
	}
	document, err := Read(root, "orphan")
	if err != nil || obj(obj(obj(obj(document.Get("chat")).Get("state")).Get("runs")).Get("orphan-run")).Get("status") != "interrupted" {
		t.Fatal("Orphan retained running status", document, err)
	}
	if string(chatRunTestBytes(t, root)) != string(active) {
		t.Fatal("Retry interrupted a live run")
	}
	if result, err := h.RecoverDirectory("user-1", root, nil); err != nil || len(arr(result.Get("changed"))) != 0 {
		t.Fatal("Completed recovery repeated", result, err)
	}
}

func TestDirectoryRecoveryPublicationDoesNotBlockAnotherProfile(t *testing.T) {
	h := NewLiveRuns(&Owner{}, LiveRunEffects{})
	defer h.Detach()
	first, second := chatRunTestRoot(t), chatRunTestRoot(t)
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		_, err := h.RecoverDirectory("user-1", first, func(q *Object) (*Object, error) { close(entered); <-release; return h.RecoverOrphans("user-1", q) })
		done <- err
	}()
	<-entered
	defer func() {
		close(release)
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	healthy := make(chan error, 1)
	go func() { _, err := h.RecoverDirectory("other", second, nil); healthy <- err }()
	select {
	case err := <-healthy:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("Unrelated profile waited for another publication")
	}
}

func TestDirectoryRecoveryRetainsAnUnavailableSource(t *testing.T) {
	h := NewLiveRuns(&Owner{}, LiveRunEffects{})
	defer h.Detach()
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	chatRunTestFrame(t, &c, root)
	if _, err := h.ownerQuery(New("op", "autonomy", "action", "application", "command", "list", "directory", root)); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, root+"-held"); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root + "-held")
	if _, err := h.RecoverDirectory("user-1", root, nil); err == nil {
		t.Fatal("Unavailable directory became empty recovery")
	}
	if err := os.Rename(root+"-held", root); err != nil {
		t.Fatal(err)
	}
	if result, err := h.RecoverDirectory("user-1", root, nil); err != nil || len(arr(result.Get("changed"))) != 1 {
		t.Fatal("Original source did not recover", result, err)
	}
}
