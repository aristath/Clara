package playbooks

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRetainedAdmissionGuardsFreshOwner(t *testing.T) {
	f := testFiles(t, t.TempDir())
	if err := f.begin(); err != nil {
		t.Fatal(err)
	}
	input := j.New("id", "a", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1", "dedupeKey", "same")
	if _, err := f.enqueue(input, 10); err != nil {
		t.Fatal(err)
	}
	op, err := f.prepare(uuid())
	if err != nil {
		t.Fatal(err)
	}
	f.publish = func(from, to string) error {
		if strings.Contains(to, "/pending/") {
			return errors.New("journal unavailable")
		}
		return os.Rename(from, to)
	}
	if err := f.commit(op); err == nil {
		t.Fatal("expected unpublished save")
	}
	root := f.Root
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	next := testFiles(t, root)
	completed, err := next.adoptRetained([]any{op})
	if err != nil || len(completed) != 0 {
		t.Fatalf("adopt unpublished: %v %v", completed, err)
	}
	if _, err := invoke(next, "enqueueWorkItem", []any{input.Copy().Merge(j.New("id", "b")), float64(10)}); err == nil {
		t.Fatal("duplicate admitted before retained work was durable")
	}
	if err := next.commit(op); err != nil {
		t.Fatal(err)
	}
	result := object(mustCall(t, next, "enqueueWorkItem", input.Copy().Merge(j.New("id", "b")), float64(10)))
	if result.Get("id") != "a" {
		t.Fatal("dedupe did not find retained work")
	}
	completed, err = next.adoptRetained([]any{op})
	if err != nil || len(completed) != 1 || len(next.pending.Keys()) != 0 {
		t.Fatalf("completed intent reblocked admission: %v %v", completed, err)
	}
}

func TestStaleDeferredMirrorDoesNotRedoCompletedRecovery(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "claimNextWorkItem", float64(30))
	mustCall(t, f, "markWorkItemRunning", "one", float64(30))
	mustCall(t, f, "updatePlaybookRun", "one", j.New("status", "running"), float64(30))
	mustCall(t, f, "upsertPlaybookRunStep", j.New("runId", "one", "stepId", "save", "stepType", "tool", "status", "running", "resumePolicy", "non_resumable"), float64(30))
	path := filepath.Join(f.Root, stepPath("one", "save"), "meta.json")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	mustCall(t, f, "recoverInterruptedWorkItems", float64(40))
	mustCall(t, f, "recoverInterruptedPlaybookRuns", float64(40))
	mirror := f.deferredSnapshot()
	if len(mirror) != 1 {
		t.Fatal("missing deferred recovery")
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	f.retryNow()
	if len(f.deferred) != 0 {
		t.Fatal("repaired run remains deferred")
	}
	state, err := os.ReadFile(filepath.Join(f.Root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	root := f.Root
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	next := testFiles(t, root)
	if err := next.restoreDeferred(mirror); err != nil {
		t.Fatal(err)
	}
	if len(next.deferred) != 0 {
		t.Fatal("stale mirror revived completed recovery")
	}
	after, err := os.ReadFile(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(state) {
		t.Fatal("stale mirror allocated another recovery transaction")
	}
	if object(mustCall(t, next, "getPlaybookRunStep", "one", "save")).Get("status") != "interrupted" {
		t.Fatal("checkpoint changed on restoration")
	}
}

func TestVerifiedCommitAcknowledgesLostReplyWithoutAnotherWrite(t *testing.T) {
	engine := NewEngine()
	defer engine.Close()
	root := t.TempDir()
	request := func(op string, fields ...any) *Object {
		return engine.Execute(j.New("directory", root, "handle", "writer", "op", op).Merge(j.New(fields...)))
	}
	if result := request("begin"); result.Has("error") {
		t.Fatal(j.Encode(result))
	}
	if result := request("createPlaybookRun", "args", []any{j.New("id", "one", "playbookId", "p", "mode", "manual", "runAsUserId", "user-1"), float64(1)}); result.Has("error") {
		t.Fatal(j.Encode(result))
	}
	prepared := object(request("prepare", "id", uuid()).Get("value"))
	if result := request("commit", "prepared", prepared); result.Has("error") {
		t.Fatal(j.Encode(result))
	}
	owner := engine.owners["writer"]
	owner.files.publish = func(string, string) error { return errors.New("disk unavailable after completed publication") }
	result := request("commit", "prepared", prepared, "retained", []any{prepared})
	if result.Has("error") {
		t.Fatalf("verified completion retried a write: %s", j.Encode(result))
	}
	if len(array(result.Get("completed"))) != 1 {
		t.Fatal("lost reply not acknowledged")
	}
}
