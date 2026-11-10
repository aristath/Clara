package playbooks

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeOperationBatchRetainsExactPreparedResultDuringPublicationRepair(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime")
	runtime := NewRuntime(root)
	t.Cleanup(func() {
		if err := runtime.Close(); err != nil {
			t.Error(err)
		}
	})
	operations := []any{
		j.New("method", "createPlaybookRun", "args", []any{j.New("id", "run", "playbookId", "fixture", "mode", "manual", "runAsUserId", "user-1", "inputs", j.New()), float64(1000)}),
		j.New("method", "appendPlaybookRunEvent", "args", []any{"run", "node:complete", j.New("output", "Accepted physical result"), nil, float64(1001)}),
	}
	publication, err := runtime.Prepare(operations...)
	if err != nil {
		t.Fatal(err)
	}
	value := j.Clone(publication.Value)
	f := runtime.owner.files
	original := f.publish
	runtime.owner.mu.Lock()
	f.publish = func(from, to string) error {
		if strings.Contains(to, string(filepath.Separator)+"events"+string(filepath.Separator)) {
			return errors.New("controlled accepted-result publication failure")
		}
		return original(from, to)
	}
	runtime.owner.mu.Unlock()
	if err := runtime.Commit(publication); err == nil || !isStorage(err) {
		t.Fatalf("publication failure was not retained: %v", err)
	}
	state, err := os.ReadFile(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	runtime.owner.mu.Lock()
	f.publish = original
	runtime.owner.mu.Unlock()
	for range 2 {
		if err := runtime.Commit(publication); err != nil {
			t.Fatal(err)
		}
	}
	after, err := os.ReadFile(filepath.Join(root, "state.json"))
	if err != nil || string(after) != string(state) {
		t.Fatal("retry allocated another event or revision", err)
	}
	if !j.DeepEqual(value, publication.Value) {
		t.Fatal("prepared caller result changed during repair")
	}
	events, err := runtime.Read("listPlaybookRunEvents", "run")
	rows := array(events)
	if err != nil || len(rows) != 1 || object(object(rows[0]).Get("payload")).Get("output") != "Accepted physical result" {
		t.Fatalf("accepted event was lost or repeated: %v %s", err, j.Encode(events))
	}
}

func TestNativeOperationBatchCannotInterleaveAnUnpublishedTransaction(t *testing.T) {
	runtime := NewRuntime(filepath.Join(t.TempDir(), "runtime"))
	t.Cleanup(func() {
		if err := runtime.Close(); err != nil {
			t.Error(err)
		}
	})
	prepare := func(id string) (*Publication, error) {
		return runtime.Prepare(j.New("method", "enqueueWorkItem", "args", []any{j.New("id", id, "scheduleId", "playbook:fixture:queue", "playbookId", "fixture", "runAsUserId", "user-1"), float64(1000)}))
	}
	first, err := prepare("first")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = prepare("second"); err == nil || !isStorage(err) {
		t.Fatalf("a second writer interleaved prepared records: %v", err)
	}
	if err := runtime.Commit(first); err != nil {
		t.Fatal(err)
	}
	second, err := prepare("second")
	if err != nil {
		t.Fatal("healthy admission did not resume after publication", err)
	}
	if err := runtime.Commit(second); err != nil {
		t.Fatal(err)
	}
	foreign := NewRuntime(filepath.Join(t.TempDir(), "foreign"))
	if err := foreign.Commit(first); err == nil {
		t.Fatal("a prepared publication crossed runtime ownership")
	}
	if _, err := os.Stat(foreign.owner.files.Root); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("refused foreign publication initialized storage", err)
	}
}

func TestNativeRuntimeReadCannotBypassAtomicPublication(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime")
	runtime := NewRuntime(root)
	if _, err := runtime.Read("enqueueWorkItem", j.New("id", "unpublished")); err == nil {
		t.Fatal("a query bypassed canonical transaction publication")
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a refused query initialized execution storage", err)
	}
}
