package playbooks

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func unreadableExpirations(t *testing.T, root string) string {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("directory permissions require an unprivileged user")
	}
	path := filepath.Join(root, "expired")
	if err := os.MkdirAll(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0700) })
	return path
}

func TestUnreadableRetentionDoesNotBlockHealthyInventory(t *testing.T) {
	f := fixture(t)
	changes := f.inventoryChanges()
	snapshot := j.New("directory", changes.Get("directory"), "metadata", changes.Get("added"))
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	path := unreadableExpirations(t, f.Root)
	next := testFiles(t, f.Root)
	if err := next.restoreInventory(snapshot); err != nil {
		t.Fatal(err)
	}
	if items := array(mustCall(t, next, "listWorkItems")); len(items) != 1 {
		t.Fatal(items)
	}
	input := j.New("id", "healthy", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1")
	if got := object(mustCall(t, next, "enqueueWorkItem", input, float64(20))); got.Get("id") != "healthy" {
		t.Fatal(got)
	}
	if refs, err := next.pendingReferences(); err != nil || len(refs) != 3 {
		t.Fatal("healthy references became unavailable", refs, err)
	}
	if _, err := next.prune(nil, 86400000+100); err == nil || !isStorage(err) {
		t.Fatal("retention failure was not retryable storage", err)
	}
	if !next.expirationPending || !next.hasRetry() {
		t.Fatal("retention recovery was abandoned")
	}
	if err := os.Chmod(path, 0700); err != nil {
		t.Fatal(err)
	}
	next.retryNow()
	if next.expirationPending || next.hasRetry() {
		t.Fatal("retention did not recover after permissions were restored")
	}
}

func TestUnreadableRetentionPreservesMissingIdentityGuards(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "updatePlaybookRun", "one", j.New("status", "succeeded", "completedAt", 21), float64(21))
	healthy := j.New("id", "healthy", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1")
	mustCall(t, f, "enqueueWorkItem", healthy, float64(86400000+50))
	changes := f.inventoryChanges()
	snapshot := j.New("directory", changes.Get("directory"), "metadata", changes.Get("added"))
	f.inventoryTransport = true
	f.acknowledgeInventory(number(changes.Get("revision")))
	if _, err := f.prune(nil, 86400000+100); err != nil {
		t.Fatal(err)
	}
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	path := unreadableExpirations(t, f.Root)
	next := testFiles(t, f.Root)
	next.inventoryTransport = true
	if err := next.restoreInventory(snapshot); err != nil {
		t.Fatal(err)
	}
	input := healthy.Copy().Merge(j.New("id", "new"))
	if _, err := invoke(next, "enqueueWorkItem", []any{input, float64(86400000 + 101)}); err == nil || !isStorage(err) {
		t.Fatal("unverified retention released missing identities", err)
	}
	if got := object(mustCall(t, next, "claimNextWorkItem", float64(86400000+101))); got.Get("id") != "healthy" {
		t.Fatal("healthy work could not continue", got)
	}
	if _, err := next.pendingReferences(); err == nil || !isStorage(err) {
		t.Fatal("missing expected references became an empty result", err)
	}
	if err := os.Chmod(path, 0700); err != nil {
		t.Fatal(err)
	}
	next.retryNow()
	if next.hasRetry() {
		t.Fatal("verified retention did not release missing-identity guards")
	}
	if got := object(mustCall(t, next, "enqueueWorkItem", input, float64(86400000+102))); got.Get("id") != "new" {
		t.Fatal(got)
	}
}
