package playbooks

import (
	"errors"
	storage "github.com/aristath/go-storage"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestInventoryDeltasRemainUntilTheirReplyIsAcknowledged(t *testing.T) {
	f := fixture(t)
	first := f.inventoryChanges()
	if len(array(first.Get("added"))) != 2 {
		t.Fatal(j.Encode(first))
	}
	if string(j.Encode(first)) != string(j.Encode(f.inventoryChanges())) {
		t.Fatal("lost reply consumed inventory changes")
	}
	step := stepPath("one", "later") + "/meta.json"
	f.rememberMetadata(step, true)
	f.acknowledgeInventory(number(first.Get("revision")))
	next := f.inventoryChanges()
	if added := array(next.Get("added")); len(added) != 1 || added[0] != step {
		t.Fatal("acknowledgement discarded newer timer changes", j.Encode(next))
	}
	f.rememberMetadata(step, false)
	f.acknowledgeInventory(number(next.Get("revision")))
	last := f.inventoryChanges()
	if removed := array(last.Get("removed")); len(removed) != 1 || removed[0] != step {
		t.Fatal("lost removal reply was discarded", j.Encode(last))
	}
}

func TestReconnectRequestsInventoryUntilRestorationSucceeds(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime")
	previous := NewEngine()
	q := j.New("directory", root, "handle", "core", "op", "ensure", "inventoryRevision", 0)
	initial := previous.Execute(q)
	if initial.Has("error") {
		t.Fatal(j.Encode(initial))
	}
	inventory := object(initial.Get("inventory"))
	snapshot := j.New("directory", inventory.Get("directory"), "metadata", []any{})
	previous.Close()
	if err := os.Rename(root, root+"-saved"); err != nil {
		t.Fatal(err)
	}
	next := NewEngine()
	defer next.Close()
	q.Set("owner", initial.Get("owner"))
	for range 2 {
		response := next.Execute(q)
		if response.Get("restoreInventory") != true {
			t.Fatal("request executed before its inventory was restored", j.Encode(response))
		}
		q.Set("owner", response.Get("owner"))
		if _, err := os.Stat(root); !os.IsNotExist(err) {
			t.Fatal("reconnect recreated a missing source", err)
		}
	}
	q.Set("inventory", snapshot)
	response := next.Execute(q)
	if !response.Has("error") {
		t.Fatal("missing source accepted", j.Encode(response))
	}
	if err := os.Rename(root+"-saved", root); err != nil {
		t.Fatal(err)
	}
	q.Del("inventory")
	if response := next.Execute(q); response.Has("error") {
		t.Fatal("restoration did not recover", j.Encode(response))
	}
}

func TestRetentionLostReplyReconcilesInventoryAfterRestart(t *testing.T) {
	f := fixture(t)
	_, err := f.atomic(uuid(), func() (any, error) {
		return f.updateRun("one", j.New("status", "succeeded", "completedAt", 21), 21)
	})
	if err != nil {
		t.Fatal(err)
	}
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
	reopened := testFiles(t, f.Root)
	reopened.inventoryTransport = true
	if err := reopened.restoreInventory(snapshot); err != nil {
		t.Fatal(err)
	}
	if rows, err := reopened.pendingReferences(); err != nil || len(rows) != 0 {
		t.Fatal("intentional retention became missing work after a lost reply", rows, err)
	}
	removed := reopened.inventoryChanges()
	if len(array(removed.Get("removed"))) != 2 {
		t.Fatal("retention was not mirrored", j.Encode(removed))
	}
	reopened.acknowledgeInventory(number(removed.Get("revision")))
	if err := reopened.removeCompleted(nil); err != nil {
		t.Fatal(err)
	}
	if names, err := os.ReadDir(filepath.Join(f.Root, "expired")); err != nil || len(names) != 0 {
		t.Fatal("acknowledged retention was not cleaned", names, err)
	}
}

func TestCompletedRetainedSaveRestoresItsInventoryAfterLostCommitReply(t *testing.T) {
	root := t.TempDir()
	previous := NewEngine()
	q := j.New("directory", root, "handle", "core", "op", "begin", "inventoryRevision", 0)
	initial := previous.Execute(q)
	if initial.Has("error") {
		t.Fatal(j.Encode(initial))
	}
	snapshot := j.New("directory", object(initial.Get("inventory")).Get("directory"), "metadata", []any{})
	q.Set("owner", initial.Get("owner"))
	q.Set("op", "enqueueWorkItem")
	q.Set("args", []any{j.New("id", "one", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1"), float64(10)})
	if response := previous.Execute(q); response.Has("error") {
		t.Fatal(j.Encode(response))
	}
	q.Set("op", "prepare")
	q.Set("id", uuid())
	prepared := previous.Execute(q).Get("value")
	q.Set("op", "commit")
	q.Set("prepared", prepared)
	if response := previous.Execute(q); response.Has("error") {
		t.Fatal(j.Encode(response))
	}
	// Core never received that successful commit reply and retains its old guard.
	previous.Close()
	next := NewEngine()
	defer next.Close()
	q.Set("retained", []any{prepared})
	handshake := next.Execute(q)
	if handshake.Get("restoreInventory") != true {
		t.Fatal(j.Encode(handshake))
	}
	q.Set("owner", handshake.Get("owner"))
	q.Set("inventory", snapshot)
	response := next.Execute(q)
	if response.Has("error") || len(array(response.Get("completed"))) != 1 {
		t.Fatal(j.Encode(response))
	}
	added := array(object(response.Get("inventory")).Get("added"))
	if len(added) != 1 || added[0] != queuePath("one")+"/meta.json" {
		t.Fatal("acknowledged save lost its cleanup guard", j.Encode(response))
	}
}

func TestReadingExistingMetadataRetainsItsInventory(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "upsertPlaybookRunStep", j.New("runId", "one", "stepId", "existing", "stepType", "tool", "status", "running"), float64(20))
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	reopened := testFiles(t, f.Root)
	path := stepPath("one", "existing") + "/meta.json"
	if _, err := reopened.read(path, false); err != nil {
		t.Fatal(err)
	}
	added := array(reopened.inventoryChanges().Get("added"))
	if len(added) != 1 || added[0] != path {
		t.Fatal("existing metadata read lost its reconnect guard", added)
	}
}

func TestClosePreservesWriterInReplacementDirectory(t *testing.T) {
	f := fixture(t)
	if err := os.Rename(f.Root, f.Root+"-saved"); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = os.RemoveAll(f.Root)
		if err := os.Rename(f.Root+"-saved", f.Root); err != nil {
			t.Fatal(err)
		}
	}()
	if err := os.Mkdir(f.Root, 0700); err != nil {
		t.Fatal(err)
	}
	writer := filepath.Join(f.Root, "writer.json")
	if err := os.WriteFile(writer, []byte("other owner"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := f.close(); err == nil {
		t.Fatal("closed a replaced source")
	}
	if data, err := os.ReadFile(writer); err != nil || string(data) != "other owner" {
		t.Fatal("removed another source's writer", string(data), err)
	}
}

func TestAcknowledgedRetentionRetriesFailedCleanup(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "updatePlaybookRun", "one", j.New("status", "succeeded", "completedAt", 21), float64(21))
	f.inventoryTransport = true
	f.acknowledgeInventory(number(f.inventoryChanges().Get("revision")))
	if _, err := f.prune(nil, 86400000+100); err != nil {
		t.Fatal(err)
	}
	f.removeAll = func(string) error { return errors.New("temporary cleanup failure") }
	f.acknowledgeInventory(number(f.inventoryChanges().Get("revision")))
	if !f.expirationPending || !f.hasRetry() {
		t.Fatal("failed acknowledged cleanup was abandoned")
	}
	f.removeAll = storage.RemoveAll
	f.retryNow()
	if f.expirationPending {
		t.Fatal("repaired cleanup did not complete")
	}
	if entries, err := os.ReadDir(filepath.Join(f.Root, "expired")); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}

func TestRestoredInventoryBlocksAdmissionUntilRecordReturns(t *testing.T) {
	for _, kind := range []string{"queue", "run", "step"} {
		for _, directory := range []bool{false, true} {
			name := kind + "/file"
			if directory {
				name = kind + "/directory"
			}
			t.Run(name, func(t *testing.T) {
				f := testFiles(t, t.TempDir())
				input := j.New("id", "one", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1", "dedupeKey", "same-request")
				mustCall(t, f, "enqueueWorkItem", input, float64(1))
				mustCall(t, f, "enqueueWorkItem", input.Copy().Merge(j.New("id", "healthy", "dedupeKey", "healthy")), float64(2))
				mustCall(t, f, "createPlaybookRun", input.Copy().Merge(j.New("mode", "queued", "workItemId", "one")), float64(3))
				mustCall(t, f, "upsertPlaybookRunStep", j.New("runId", "one", "stepId", "generate", "stepType", "tool", "status", "running"), float64(4))
				changes := f.inventoryChanges()
				snapshot := j.New("directory", changes.Get("directory"), "metadata", changes.Get("added"))
				if err := f.close(); err != nil {
					t.Fatal(err)
				}
				path := queuePath("one")
				if kind == "run" {
					path = runPath("one")
				} else if kind == "step" {
					path = stepPath("one", "generate")
				}
				source := filepath.Join(f.Root, path)
				if !directory {
					source = filepath.Join(source, "meta.json")
				}
				parked := filepath.Join(t.TempDir(), "parked")
				if err := os.Rename(source, parked); err != nil {
					t.Fatal(err)
				}
				defer func() {
					if _, err := os.Stat(parked); err == nil {
						_ = os.Rename(parked, source)
					}
				}()
				next := testFiles(t, f.Root)
				if err := next.restoreInventory(snapshot); err != nil {
					t.Fatal(err)
				}
				duplicate := input.Copy().Merge(j.New("id", "duplicate"))
				if value, err := invoke(next, "enqueueWorkItem", []any{duplicate, float64(10)}); err == nil || !isStorage(err) {
					t.Fatalf("missing known %s allowed admission: %s, %v", kind, j.Encode(value), err)
				}
				if got := object(mustCall(t, next, "getWorkItem", "healthy")); got.Get("id") != "healthy" {
					t.Fatal("healthy work became unavailable")
				}
				if claimed := object(mustCall(t, next, "claimNextWorkItem", float64(20))); claimed.Get("id") != "healthy" {
					t.Fatal("claimed work with missing records", j.Encode(claimed))
				}
				if err := os.Rename(parked, source); err != nil {
					t.Fatal(err)
				}
				next.retryNow()
				if got := object(mustCall(t, next, "enqueueWorkItem", duplicate, float64(30))); got.Get("id") != "one" {
					t.Fatal("restoration failed to recover deduplication", j.Encode(got))
				}
				if next.hasRetry() {
					t.Fatal("restored inventory remained blocked")
				}
			})
		}
	}
}

func TestVerifiedRetentionAllowsAdmissionAfterReconnect(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "updatePlaybookRun", "one", j.New("status", "succeeded", "completedAt", 21), float64(21))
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
	next := testFiles(t, f.Root)
	if err := next.restoreInventory(snapshot); err != nil {
		t.Fatal(err)
	}
	input := j.New("id", "new", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1")
	if got := object(mustCall(t, next, "enqueueWorkItem", input, float64(86400000+101))); got.Get("id") != "new" {
		t.Fatal("verified retention blocked admission", j.Encode(got))
	}
	if len(next.broken) != 0 {
		t.Fatal("verified retention left missing-identity guards", next.broken)
	}
}
