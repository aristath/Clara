package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	"os"
	"path/filepath"
	"testing"
)

func TestPendingReferencesRefreshAfterColdLoad(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "upsertPlaybookRunStep", j.New("runId", "one", "stepId", "waiting", "stepType", "tool", "status", "waiting"), float64(20))
	mustCall(t, f, "updatePlaybookRun", "one", j.New("status", "succeeded"), float64(21))
	mustCall(t, f, "finishWorkItem", "one", "succeeded", nil, float64(21))
	if err := f.close(); err != nil {
		t.Fatal(err)
	}
	f = testFiles(t, f.Root)
	check := func(want int) {
		t.Helper()
		rows, err := f.pendingReferences()
		if err != nil || len(rows) != want {
			t.Fatalf("references: %s, %v; want %d", j.Encode(rows), err, want)
		}
	}
	check(1) // A waiting step remains protected under a completed parent.
	path := filepath.Join(f.Root, stepPath("one", "waiting"), "meta.json")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	record, err := records.Read(path)
	if err != nil {
		t.Fatal(err)
	}
	meta := object(record.Get("value"))
	meta.Set("status", "succeeded")
	if err := records.Write(path, records.Envelope(meta, number(record.Get("revision"))+1)); err != nil {
		t.Fatal(err)
	}
	check(0) // The next request observes the changed canonical record.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pendingReferences(); err == nil {
		t.Fatal("a missing known step became an authoritative empty result")
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	check(1)
}

func TestPendingReferencesUseOwnerStateAndRejectDamagedInventory(t *testing.T) {
	f := fixture(t)
	rows, err := f.pendingReferences()
	if err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
	object(rows[0]).Set("status", "changed by caller")
	rows, err = f.pendingReferences()
	if err != nil || object(rows[0]).Get("status") == "changed by caller" {
		t.Fatal(rows, err)
	}
	f.broken[queuePath("damaged")+"/meta.json"] = true
	if _, err = f.pendingReferences(); err == nil {
		t.Fatal("damaged inventory became an authoritative reference list")
	}
	delete(f.broken, queuePath("damaged")+"/meta.json")
	path := filepath.Join(f.Root, queuePath("one"), "meta.json")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = f.pendingReferences(); err == nil {
		t.Fatal("trusted cached metadata after canonical record was damaged")
	}
	if err = os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if rows, err = f.pendingReferences(); err != nil || len(rows) != 2 {
		t.Fatal(rows, err)
	}
}
func TestPendingReferencesDoNotCreateMissingStore(t *testing.T) {
	root := filepath.Join(t.TempDir(), "missing")
	f := newFiles(root, func() {})
	if rows, err := f.pendingReferences(); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
func TestSourceHashesKeepJavaScriptOrderAndExcludeRuntimeState(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"playbook.js", "\U0001f600.md", "\uffff.md", "metadata.json"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(root, ".work"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".work", "checkpoint.js"), []byte("runtime"), 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := sourceHashes(root, "")
	if err != nil || len(rows) != 3 {
		t.Fatal(rows, err)
	}
	if array(rows[1])[0] != "\U0001f600.md" || array(rows[2])[0] != "\uffff.md" {
		t.Fatalf("changed JavaScript order: %s", j.Encode(rows))
	}
}

func TestPendingReferencesIncludeStepsUnderTerminalRuns(t *testing.T) {
	f := fixture(t)
	_, err := f.atomic(uuid(), func() (any, error) {
		if _, err := f.upsertStep(j.New("runId", "one", "stepId", "generate", "stepType", "tool", "status", "waiting", "idempotencyKey", "step-backend-reference"), 20); err != nil {
			return nil, err
		}
		return f.updateRun("one", j.New("status", "failed"), 21)
	})
	if err != nil {
		t.Fatal(err)
	}
	rows, err := f.pendingReferences()
	if err != nil || len(rows) != 1 || object(rows[0]).Get("idempotencyKey") != "step-backend-reference" {
		t.Fatalf("lost active step under failed parent: %s %v", j.Encode(rows), err)
	}
	path := filepath.Join(f.Root, stepPath("one", "generate"), "meta.json")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = f.pendingReferences(); err == nil {
		t.Fatal("unreadable step metadata became authoritative empty references")
	}
	if err = os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if rows, err = f.pendingReferences(); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
}
func TestPendingReferencesRetainStagedStepsWithoutLeakingRollback(t *testing.T) {
	f := fixture(t)
	if err := f.begin(); err != nil {
		t.Fatal(err)
	}
	if _, err := f.upsertStep(j.New("runId", "one", "stepId", "unpublished", "stepType", "tool", "status", "running", "idempotencyKey", "staged-reference"), 20); err != nil {
		t.Fatal(err)
	}
	if _, err := f.updateRun("one", j.New("status", "failed"), 21); err != nil {
		t.Fatal(err)
	}
	rows, err := f.pendingReferences()
	if err != nil || len(rows) != 3 || object(rows[2]).Get("idempotencyKey") != "staged-reference" {
		t.Fatal(rows, err)
	}
	f.staging = nil
	rows, err = f.pendingReferences()
	if err != nil || len(rows) != 2 {
		t.Fatal("staged query escaped rollback", rows, err)
	}
}

func TestPendingReferencesRejectMissingKnownMetadata(t *testing.T) {
	for _, kind := range []string{"queue", "run", "step"} {
		for _, removeDirectory := range []bool{false, true} {
			name := kind + "/file"
			if removeDirectory {
				name = kind + "/directory"
			}
			t.Run(name, func(t *testing.T) {
				f := fixture(t)
				_, err := f.atomic(uuid(), func() (any, error) {
					return f.upsertStep(j.New("runId", "one", "stepId", "generate", "stepType", "tool", "status", "running", "idempotencyKey", "protected-step"), 20)
				})
				if err != nil {
					t.Fatal(err)
				}
				if rows, err := f.pendingReferences(); err != nil || len(rows) != 3 {
					t.Fatal(rows, err)
				}
				relative := queuePath("one")
				if kind == "run" {
					relative = runPath("one")
				}
				if kind == "step" {
					relative = stepPath("one", "generate")
				}
				source := filepath.Join(f.Root, relative)
				if !removeDirectory {
					source = filepath.Join(source, "meta.json")
				}
				retained := filepath.Join(f.Root, "repair-"+uuid())
				if err = os.Rename(source, retained); err != nil {
					t.Fatal(err)
				}
				if rows, err := f.pendingReferences(); err == nil {
					t.Fatalf("missing %s became a complete snapshot: %s", kind, j.Encode(rows))
				}
				if err = os.Rename(retained, source); err != nil {
					t.Fatal(err)
				}
				if rows, err := f.pendingReferences(); err != nil || len(rows) != 3 {
					t.Fatal("restored work remained blocked", rows, err)
				}
			})
		}
	}
}
func TestPendingReferencesRequireStepMetadataAfterReopen(t *testing.T) {
	f := fixture(t)
	_, err := f.atomic(uuid(), func() (any, error) {
		return f.upsertStep(j.New("runId", "one", "stepId", "generate", "stepType", "tool", "status", "running"), 20)
	})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.Root, stepPath("one", "generate"), "meta.json")
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = f.close(); err != nil {
		t.Fatal(err)
	}
	reopened := testFiles(t, f.Root)
	if rows, err := reopened.pendingReferences(); err == nil {
		t.Fatalf("missing metadata in a discovered step directory was ignored: %s", j.Encode(rows))
	}
	if err = os.WriteFile(path, saved, 0600); err != nil {
		t.Fatal(err)
	}
	if rows, err := reopened.pendingReferences(); err != nil || len(rows) != 3 {
		t.Fatal(rows, err)
	}
}
func TestRetentionReleasesKnownMetadataGuards(t *testing.T) {
	f := fixture(t)
	_, err := f.atomic(uuid(), func() (any, error) {
		if _, err := f.upsertStep(j.New("runId", "one", "stepId", "done", "stepType", "tool", "status", "succeeded"), 20); err != nil {
			return nil, err
		}
		return f.updateRun("one", j.New("status", "succeeded", "completedAt", 21), 21)
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.pendingReferences(); err != nil {
		t.Fatal(err)
	}
	if _, err = f.prune(nil, 86400000+100); err != nil {
		t.Fatal(err)
	}
	if rows, err := f.pendingReferences(); err != nil || len(rows) != 0 {
		t.Fatal("legitimate retention left stale missing-record guards", rows, err)
	}
	if len(f.knownMetadata) != 0 {
		t.Fatal("retained expired metadata paths", f.knownMetadata)
	}
}
