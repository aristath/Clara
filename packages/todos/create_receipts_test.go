package todos

import (
	"context"
	"errors"
	"fmt"
	calendar "github.com/aristath/go-calendar"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestCreateRequestSurvivesRestartDeletionAndRecurrence(t *testing.T) {
	h := newHarness(t)
	input := recurrence()
	input["requestId"] = "phone-create"
	input["done"] = true
	first := h.create(input)
	h.restart()
	if again := h.create(input); again["id"] != first["id"] {
		t.Fatal("retry created a task", again)
	}
	if items := array(h.must("query", Object{"options": Object{"archived": "all"}})); len(items) != 2 {
		t.Fatal("retry created another successor", items)
	}
	events := len(h.names("outbox"))
	h.update(first["id"], Object{"archived": true})
	if again := h.create(input); again["id"] != first["id"] {
		t.Fatal("archive lost receipt")
	}
	h.must("delete", Object{"id": first["id"]})
	h.restart()
	afterDelete := len(h.names("outbox"))
	h.assertError("create", Object{"input": input}, "was deleted")
	if h.must("get", Object{"id": first["id"]}) != nil {
		t.Fatal("retry resurrected deleted task")
	}
	if len(h.names("outbox")) != afterDelete || events != 2 {
		t.Fatal("retry emitted an event")
	}
	input["title"] = "Different intent"
	h.assertError("create", Object{"input": input}, "different input")
}
func TestOverlappingCreateRequestsRecheckAfterDateWork(t *testing.T) {
	for _, operation := range []string{"normalizeDate", "adjacent"} {
		t.Run(operation, func(t *testing.T) {
			h := newHarness(t)
			input := recurrence()
			input["requestId"] = "overlapping"
			if operation == "adjacent" {
				input["done"] = true
			}
			original := calendarExecute
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			calendarExecute = func(ctx context.Context, q calendar.Request, c calendar.Config) (any, error) {
				if q.Operation == operation {
					once.Do(func() { close(entered); <-release })
				}
				return original(ctx, q, c)
			}
			request, _ := jsonBytes(Object{"op": "create", "directory": h.root, "calendarConfig": h.config, "input": input}, false)
			first := h.e.Dispatch(request)
			<-entered
			calendarExecute = original
			second := h.create(input)
			close(release)
			var reply Object
			if err := decode(<-first, &reply); err != nil || reply["error"] != nil {
				t.Fatal(reply, err)
			}
			if object(reply["value"])["id"] != second["id"] {
				t.Fatal("overlapping requests created different tasks", reply, second)
			}
			expected := 1
			if operation == "adjacent" {
				expected = 2
			}
			if len(array(h.must("query", nil))) != expected || len(h.names("outbox")) != expected {
				t.Fatal("duplicate effect")
			}
		})
	}
}
func TestCreateReceiptRecoveryAndDamageIsolation(t *testing.T) {
	h := newHarness(t)
	input := Object{"title": "Retained", "requestId": "interrupted"}
	renameFile = func(a, b string) error {
		if filepath.Base(filepath.Dir(b)) == "creates" && filepath.Ext(b) == ".json" {
			return errors.New("receipt unavailable")
		}
		return os.Rename(a, b)
	}
	first := h.create(input)
	h.restart()
	if again := h.create(input); again["id"] != first["id"] {
		t.Fatal("pending receipt lost", again)
	}
	renameFile = os.Rename
	h.now += 3001
	h.restart()
	h.create(input)
	if len(h.names("operations")) != 0 {
		t.Fatal("receipt recovery unfinished")
	}
	if err := os.WriteFile(filepath.Join(h.root, createReceiptPath("interrupted")), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	h.assertError("create", Object{"input": input}, "JSON")
	if h.create(Object{"title": "Healthy", "requestId": "unrelated"})["id"] == nil {
		t.Fatal("damaged receipt blocked healthy work")
	}
	if len(array(h.must("query", nil))) != 2 {
		t.Fatal("damaged receipt duplicated task")
	}
}

func TestUnavailableReceiptStorageNeverBecomesAnEmptyCollection(t *testing.T) {
	for _, empty := range []bool{false, true} {
		t.Run(fmt.Sprint("empty=", empty), func(t *testing.T) {
			h := newHarness(t)
			input := Object{"title": "Original", "requestId": "guarded-create"}
			first := h.create(input)
			dir, away := filepath.Join(h.root, "creates"), filepath.Join(h.root, "saved-creates")
			if err := os.Rename(dir, away); err != nil {
				t.Fatal(err)
			}
			if empty {
				if err := os.Mkdir(dir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			h.restart()
			h.assertError("create", Object{"input": input}, "receipt storage is unavailable")
			h.assertError("create", Object{"input": Object{"title": "New identity", "requestId": "new-key"}}, "receipt storage is unavailable")
			if !empty {
				if _, err := os.Stat(dir); !os.IsNotExist(err) {
					t.Fatal("missing receipt directory was recreated")
				}
			}
			if items := array(h.must("query", nil)); len(items) != 1 {
				t.Fatal("retry duplicated the original", items)
			}
			h.update(first["id"], Object{"description": "Still editable"})
			h.create(Object{"title": "Unrelated ordinary create"})
			if empty {
				if err := os.Remove(dir); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Rename(away, dir); err != nil {
				t.Fatal(err)
			}
			h.restart()
			if retry := h.create(input); retry["id"] != first["id"] || retry["description"] != "Still editable" {
				t.Fatal("restored receipt did not recover", retry)
			}
			if items := array(h.must("query", nil)); len(items) != 2 {
				t.Fatal("unexpected effects after recovery", items)
			}
		})
	}
}
func TestLegacyCreateReceiptsAreAdoptedWithoutLosingIdentity(t *testing.T) {
	h := newHarness(t)
	input := Object{"title": "Legacy", "requestId": "legacy-key"}
	first := h.create(input)
	saved, err := h.fs().read("state.json", validateState)
	if err != nil {
		t.Fatal(err)
	}
	delete(saved, "createReceiptsInitialized")
	h.write("state.json", saved)
	if err = os.Remove(filepath.Join(h.root, "creates", "initialized")); err != nil {
		t.Fatal(err)
	}
	h.restart()
	if retry := h.create(input); retry["id"] != first["id"] {
		t.Fatal("legacy receipt was lost", retry)
	}
	saved, err = h.fs().read("state.json", validateState)
	if err != nil || saved["createReceiptsInitialized"] != true {
		t.Fatal("receipt guard not retained", saved, err)
	}
}

func TestInterruptedReceiptSetupDoesNotPublishTasks(t *testing.T) {
	for _, target := range []string{"creates/initialized", "state.json"} {
		t.Run(target, func(t *testing.T) {
			h := newHarness(t)
			h.must("page", nil)
			renameFile = func(a, b string) error {
				if b == filepath.Join(h.root, target) {
					return errors.New("receipt setup interrupted")
				}
				return os.Rename(a, b)
			}
			input := Object{"title": "Pending setup", "requestId": "setup-key"}
			h.assertError("create", Object{"input": input}, "setup interrupted")
			if len(array(h.must("query", nil))) != 0 {
				t.Fatal("task published before receipt setup was durable")
			}
			renameFile = os.Rename
			h.restart()
			first := h.create(input)
			if retry := h.create(input); retry["id"] != first["id"] {
				t.Fatal("setup retry duplicated work")
			}
		})
	}
}

func TestReceiptSetupRetriesDirectoryFlushAfterGuardRename(t *testing.T) {
	h := newHarness(t)
	input := Object{"title": "Accepted before adoption", "requestId": "guard-flush-retry"}
	first := h.create(input)
	state, err := h.fs().read("state.json", validateState)
	if err != nil {
		t.Fatal(err)
	}
	delete(state, "createReceiptsInitialized")
	h.write("state.json", state)
	dir := filepath.Join(h.root, "creates")
	guard := filepath.Join(dir, "initialized")
	if err = os.Remove(guard); err != nil {
		t.Fatal(err)
	}
	published := false
	renameFile = func(a, b string) error {
		err := os.Rename(a, b)
		if err == nil && b == guard {
			published = true
		}
		return err
	}
	syncFile = func(f *os.File) error {
		if f.Name() == dir && published {
			return errors.New("guard directory flush interrupted")
		}
		return f.Sync()
	}
	// The rename succeeds but the directory entry has not been confirmed durable.
	h.restart()
	h.assertError("create", Object{"input": input}, "guard directory flush interrupted")
	if _, err = os.Stat(guard); err != nil {
		t.Fatal("guard rename did not succeed", err)
	}
	// An existing guard after restart still needs the failed flush. Do not record
	// initialization as complete while the directory remains unavailable.
	h.restart()
	h.assertError("create", Object{"input": input}, "guard directory flush interrupted")
	state, err = h.fs().read("state.json", validateState)
	if err != nil || state["createReceiptsInitialized"] == true {
		t.Fatal("unflushed guard was acknowledged", state, err)
	}
	flushed := false
	syncFile = func(f *os.File) error {
		if f.Name() == dir {
			if err := f.Sync(); err != nil {
				return err
			}
			flushed = true
			return nil
		}
		return f.Sync()
	}
	renameFile = func(a, b string) error {
		if b == filepath.Join(h.root, "state.json") && !flushed {
			return errors.New("initialization recorded before its guard was flushed")
		}
		return os.Rename(a, b)
	}
	h.restart()
	if replay := h.create(input); replay["id"] != first["id"] {
		t.Fatal("recovery duplicated the accepted create", replay)
	}
	state, err = h.fs().read("state.json", validateState)
	if err != nil || !flushed || state["createReceiptsInitialized"] != true {
		t.Fatal("guard recovery was not durable", state, err)
	}
	if len(array(h.must("query", nil))) != 1 || len(h.names("outbox")) != 1 {
		t.Fatal("guard recovery replayed an effect")
	}
	h.restart()
	if replay := h.create(input); replay["id"] != first["id"] {
		t.Fatal("recovered identity lost after restart")
	}
}
