package playbooks

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func mustCall(t *testing.T, f *Files, op string, args ...any) any {
	t.Helper()
	value, err := invoke(f, op, args)
	if err != nil {
		t.Fatalf("%s: %v", op, err)
	}
	return value
}
func fixture(t *testing.T) *Files {
	t.Helper()
	f := testFiles(t, t.TempDir())
	_, err := f.atomic(uuid(), func() (any, error) {
		input := j.New("id", "one", "scheduleId", "manual", "playbookId", "test", "runAsUserId", "user-1", "inputs", j.New("array", []any{true, nil, float64(3)}))
		if _, err := f.enqueue(input, 10); err != nil {
			return nil, err
		}
		return f.createRun(input.Copy().Merge(j.New("mode", "manual", "workItemId", "one")), 10)
	})
	if err != nil {
		t.Fatal(err)
	}
	return f
}
func prepareCompletion(t *testing.T, f *Files) *Object {
	t.Helper()
	if err := f.begin(); err != nil {
		t.Fatal(err)
	}
	if err := f.appendEvent("one", "node:complete", j.New("output", "saved output", "label", "Final"), "loop/../☃", 20); err != nil {
		t.Fatal(err)
	}
	if _, err := f.upsertStep(j.New("runId", "one", "stepId", "loop/../☃", "stepType", "tool", "status", "succeeded", "resumePolicy", "non_resumable"), 20); err != nil {
		t.Fatal(err)
	}
	op, err := f.prepare(uuid())
	if err != nil {
		t.Fatal(err)
	}
	return op
}
func TestPendingCompletionRetryAndReopen(t *testing.T) {
	for _, reopen := range []bool{false, true} {
		name := "retry"
		if reopen {
			name = "reopen"
		}
		t.Run(name, func(t *testing.T) {
			f := fixture(t)
			op := prepareCompletion(t, f)
			failure := errors.New("disk temporarily unavailable")
			f.publish = func(from, to string) error {
				if strings.HasSuffix(to, "/meta.json") && strings.Contains(to, "/steps/") {
					return failure
				}
				return os.Rename(from, to)
			}
			if err := f.commit(op); err == nil || !isStorage(err) {
				t.Fatalf("pending not classified: %v", err)
			}
			if _, err := f.prune(nil, 86400000+100); err == nil {
				t.Fatal("pruned while save pending")
			}
			f.publish = os.Rename
			if reopen {
				root := f.Root
				if err := f.close(); err != nil {
					t.Fatal(err)
				}
				f = testFiles(t, root)
				if err := f.ensure(); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := f.commit(op); err != nil {
					t.Fatal(err)
				}
				if err := f.commit(op); err != nil {
					t.Fatal(err)
				}
			}
			if got := mustCall(t, f, "getPlaybookStepOutput", "one", "loop/../☃"); got != "saved output" {
				t.Fatalf("output: %v", got)
			}
			steps := array(mustCall(t, f, "listPlaybookRunSteps", "one"))
			if len(steps) != 1 || object(steps[0]).Get("status") != "succeeded" {
				t.Fatalf("checkpoint: %s", j.Encode(steps))
			}
			events := array(mustCall(t, f, "listPlaybookRunEvents", "one"))
			if len(events) != 1 {
				t.Fatal("completion duplicated")
			}
			pending, err := names(filepath.Join(f.Root, "pending"))
			if err != nil || len(pending) != 0 {
				t.Fatalf("journal not removed: %v %v", pending, err)
			}
		})
	}
}
func TestOverlappingPendingDoesNotOverwriteRetainedSave(t *testing.T) {
	f := fixture(t)
	op := prepareCompletion(t, f)
	f.publish = func(from, to string) error {
		if strings.HasSuffix(to, "output.json") {
			return errors.New("offline")
		}
		return os.Rename(from, to)
	}
	if f.commit(op) == nil {
		t.Fatal("expected pending save")
	}
	if err := f.begin(); err != nil {
		t.Fatal(err)
	}
	if err := f.appendEvent("one", "node:complete", j.New("output", "later"), "loop/../☃", 30); err != nil {
		t.Fatal(err)
	}
	_, err := f.prepare(uuid())
	var before *pendingBefore
	if !errors.As(err, &before) {
		t.Fatalf("overlap lost: %v", err)
	}
	f.publish = os.Rename
	if err := f.flush(); err != nil {
		t.Fatal(err)
	}
	if got := mustCall(t, f, "getPlaybookStepOutput", "one", "loop/../☃"); got != "saved output" {
		t.Fatalf("pending result overwritten: %v", got)
	}
}
func TestInterruptedInitialization(t *testing.T) {
	f := testFiles(t, t.TempDir())
	once := true
	f.publish = func(from, to string) error {
		if once && strings.HasSuffix(to, "state.json") {
			once = false
			return errors.New("interrupted initialization")
		}
		return os.Rename(from, to)
	}
	if err := f.ensure(); err == nil {
		t.Fatal("expected interrupted initialization")
	}
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	f.publish = os.Rename
	if err := f.ensure(); err != nil {
		t.Fatal(err)
	}
	if values := array(mustCall(t, f, "listWorkItems")); len(values) != 0 {
		t.Fatal("invented work")
	}
}
func TestEventPagingAndResumeDoNotReadUnrelatedBodies(t *testing.T) {
	f := fixture(t)
	for _, at := range []float64{30, 10, 20} {
		mustCall(t, f, "appendPlaybookRunEvent", "one", "event", j.New("large", strings.Repeat("x", 10000)), nil, at)
	}
	bad := filepath.Join(f.Root, eventPath("one", 30, 1))
	if err := os.WriteFile(bad, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	page := array(mustCall(t, f, "listPlaybookRunEvents", "one", float64(1)))
	if len(page) != 1 || object(page[0]).Get("createdAt") != float64(10) {
		t.Fatalf("wrong first page: %s", j.Encode(page))
	}
	if _, err := invoke(f, "listPlaybookRunEvents", []any{"one", float64(10)}); err == nil {
		t.Fatal("damaged requested event was hidden")
	}
	op := prepareCompletion(t, f)
	if err := f.commit(op); err != nil {
		t.Fatal(err)
	}
	if got := mustCall(t, f, "getPlaybookStepOutput", "one", "loop/../☃"); got != "saved output" {
		t.Fatal("resume scanned damaged events")
	}
}
func TestPollingDoesNotReadCompletedHistory(t *testing.T) {
	f := testFiles(t, t.TempDir())
	for _, id := range []string{"a", "b", "c"} {
		mustCall(t, f, "enqueueWorkItem", j.New("id", id, "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1"), float64(1))
		mustCall(t, f, "finishWorkItem", id, "done", nil, float64(2))
	}
	mustCall(t, f, "listRunningWorkItems")
	for _, id := range []string{"a", "b", "c"} {
		for _, name := range []string{"meta.json", "inputs.json"} {
			if err := os.WriteFile(filepath.Join(f.Root, queuePath(id), name), []byte("broken"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if got := mustCall(t, f, "claimNextWorkItem"); got != nil {
		t.Fatal("claimed completed work")
	}
	if got := array(mustCall(t, f, "listRunningWorkItems")); len(got) != 0 {
		t.Fatal("completed work became active")
	}
	if len(f.broken) != 0 || len(f.deferred) != 0 {
		t.Fatal("poll reopened damaged completed history")
	}
}
func TestInterruptedPhysicalDeletion(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "updatePlaybookRun", "one", j.New("status", "succeeded", "completedAt", 20), float64(20))
	f.removeAll = func(path string) error {
		if strings.Contains(path, "/expired/") {
			return errors.New("interrupted removal")
		}
		return os.RemoveAll(path)
	}
	if _, err := f.prune(nil, 86400000+100); err == nil {
		t.Fatal("expected interrupted deletion")
	}
	root := f.Root
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	reopened := testFiles(t, root)
	mustCall(t, reopened, "listPlaybookRuns")
	if _, err := reopened.prune(nil, 86400000+100); err != nil {
		t.Fatal(err)
	}
	if mustCall(t, reopened, "getPlaybookRun", "one") != nil || mustCall(t, reopened, "getWorkItem", "one") != nil {
		t.Fatal("expired live records retained")
	}
	names, err := names(filepath.Join(root, "expired"))
	if err != nil || len(names) > 0 {
		t.Fatal("expired deletion not recovered")
	}
}
func TestForgivingNumericInputs(t *testing.T) {
	f := testFiles(t, t.TempDir())
	work := object(mustCall(t, f, "enqueueWorkItem", j.New("id", "one", "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1", "priority", "3", "eligibleAt", "12"), float64(10)))
	if work.Get("priority") != float64(3) || work.Get("eligibleAt") != float64(12) {
		t.Fatalf("numeric input not normalized: %s", j.Encode(work))
	}
	if mustCall(t, f, "claimNextWorkItem", float64(11)) != nil {
		t.Fatal("claimed too early")
	}
	if mustCall(t, f, "claimNextWorkItem", float64(12)) == nil {
		t.Fatal("numeric spelling prevented claim")
	}
}

func TestRetryCannotInterleaveWithCallbackOrPreparedCommit(t *testing.T) {
	f := fixture(t)
	f.deferRecovery("work", "one", 0)
	if err := f.begin(); err != nil {
		t.Fatal(err)
	}
	if err := f.appendEvent("one", "node:complete", j.New("output", "retained"), "step", 20); err != nil {
		t.Fatal(err)
	}
	f.retryNow()
	if len(f.deferred) != 1 {
		t.Fatal("background recovery interrupted callback transaction")
	}
	op, err := f.prepare(uuid())
	if err != nil {
		t.Fatal(err)
	}
	f.retryNow()
	if len(f.deferred) != 1 {
		t.Fatal("background recovery interrupted prepared publication")
	}
	if err := f.commit(op); err != nil {
		t.Fatal(err)
	}
	f.retryNow()
	if len(f.deferred) != 0 {
		t.Fatal("background recovery did not resume after publication")
	}
}

func TestRetainedPublicationReclaimsWriterAfterRestart(t *testing.T) {
	f := fixture(t)
	op := prepareCompletion(t, f)
	if err := f.commit(op); err != nil {
		t.Fatal(err)
	}
	root := f.Root
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	restarted := testFiles(t, root)
	if err := restarted.commit(op); err != nil {
		t.Fatal(err)
	}
	if !restarted.ownsLock {
		t.Fatal("retained commit published without writer ownership")
	}
	if events := array(mustCall(t, restarted, "listPlaybookRunEvents", "one")); len(events) != 1 {
		t.Fatal("lost reply duplicated event after restart")
	}
	if err := restarted.close(); err != nil {
		t.Fatal(err)
	}
	competing := testFiles(t, root)
	if err := competing.ensure(); err != nil {
		t.Fatal(err)
	}
	other := testFiles(t, root)
	if err := other.commit(op); err == nil || !strings.Contains(err.Error(), "already has a writer") {
		t.Fatalf("retained publication bypassed a live writer: %v", err)
	}
}

func TestQueueClaimKeepsPriorityTimeAndInsertionOrder(t *testing.T) {
	f := testFiles(t, t.TempDir())
	for _, row := range []struct {
		id                     string
		priority, at, eligible float64
	}{
		{"future", 99, 1, 200},
		{"damaged", 4, 30, 30},
		{"z-first", 3, 20, 20},
		{"a-later", 3, 20, 20},
		{"early", 3, 10, 10},
		{"low", 2, 1, 1},
	} {
		mustCall(t, f, "enqueueWorkItem", j.New("id", row.id, "scheduleId", "s", "playbookId", "p", "runAsUserId", "user-1", "priority", row.priority, "eligibleAt", row.eligible), row.at)
	}
	root := f.Root
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	f = testFiles(t, root)
	if err := os.WriteFile(filepath.Join(root, queuePath("damaged"), "inputs.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := mustCall(t, f, "hasRunningWorkItems"); got != false {
		t.Fatal("queued work reported as running")
	}
	for _, id := range []string{"early", "z-first", "a-later", "low"} {
		if got := object(mustCall(t, f, "claimNextWorkItem", float64(100))).Get("id"); got != id {
			t.Fatalf("claimed %v, want %s", got, id)
		}
	}
	if got := mustCall(t, f, "claimNextWorkItem", float64(100)); got != nil {
		t.Fatal("claimed damaged or ineligible work")
	}
	if got := object(mustCall(t, f, "claimNextWorkItem", float64(200))).Get("id"); got != "future" {
		t.Fatalf("eligible work was not claimed: %v", got)
	}
	if err := os.WriteFile(filepath.Join(root, queuePath("early"), "inputs.json"), []byte("damaged after claim"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := mustCall(t, f, "hasRunningWorkItems"); got != true {
		t.Fatal("running check read an unrelated body or missed claimed work")
	}
}

func TestMetadataReadsAndRolledBackWritesStayIsolated(t *testing.T) {
	f := fixture(t)
	for _, kind := range []string{"queue", "runs"} {
		for _, active := range []bool{false, true} {
			items, err := f.metadata(kind, active)
			if err != nil {
				t.Fatal(err)
			}
			object(items[0]).Set("status", "cancelled")
		}
	}
	abort := errors.New("rollback")
	_, err := f.atomic(uuid(), func() (any, error) {
		if _, err := f.finish("one", "done", nil, 20); err != nil {
			return nil, err
		}
		active, err := f.metadata("queue", true)
		if err != nil || len(active) != 0 {
			t.Fatalf("staged completion remained active: %v %v", active, err)
		}
		all, err := f.metadata("queue", false)
		if err != nil || len(all) != 1 || object(all[0]).Get("status") != "done" {
			t.Fatalf("staged completion missing: %v %v", all, err)
		}
		return nil, abort
	})
	if !errors.Is(err, abort) {
		t.Fatalf("rollback failed: %v", err)
	}
	for _, kind := range []string{"queue", "runs"} {
		for _, active := range []bool{false, true} {
			items, err := f.metadata(kind, active)
			if err != nil || len(items) != 1 || object(items[0]).Get("status") != "queued" {
				t.Fatalf("cache changed through a read or rollback: %s %v %v", kind, items, err)
			}
		}
	}
	mustCall(t, f, "finishWorkItem", "one", "done", nil, float64(30))
	active, err := f.metadata("queue", true)
	if err != nil || len(active) != 0 {
		t.Fatalf("completed work remained active: %v %v", active, err)
	}
	if got := object(mustCall(t, f, "getWorkItem", "one")).Get("status"); got != "done" {
		t.Fatal("completion was not saved")
	}
}

func TestBackgroundRetryPublishesRetainedCompletionOnce(t *testing.T) {
	f := fixture(t)
	op := prepareCompletion(t, f)
	f.publish = func(from, to string) error {
		if strings.Contains(to, "/pending/") {
			return errors.New("journal temporarily unavailable")
		}
		return os.Rename(from, to)
	}
	if err := f.commit(op); err == nil || !isStorage(err) {
		t.Fatalf("failed save not retained: %v", err)
	}
	f.publish = os.Rename
	f.retryNow()
	f.retryNow()
	if f.hasRetry() {
		t.Fatal("completed publication remained pending")
	}
	if got := mustCall(t, f, "getPlaybookStepOutput", "one", "loop/../☃"); got != "saved output" {
		t.Fatal("background retry lost the completion output")
	}
	if got := object(mustCall(t, f, "getPlaybookRunStep", "one", "loop/../☃")).Get("status"); got != "succeeded" {
		t.Fatal("background retry lost the checkpoint")
	}
	if events := array(mustCall(t, f, "listPlaybookRunEvents", "one")); len(events) != 1 {
		t.Fatal("background retry duplicated the event")
	}
}
