package todos

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	calendar "github.com/aristath/go-calendar"
)

type harness struct {
	t            *testing.T
	e            *Engine
	root, config string
	now          float64
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	config, err := filepath.Abs("../../data/calendar.json")
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, e: NewEngine(), root: t.TempDir(), config: config, now: 1000}
	rename, sync, remove, read, dates := renameFile, syncFile, removeFile, readRecord, calendarExecute
	t.Cleanup(func() {
		renameFile, syncFile, removeFile, readRecord, calendarExecute = rename, sync, remove, read, dates
	})
	return h
}
func (h *harness) run(op string, extra Object) (any, error) {
	q := Object{"op": op, "directory": h.root, "calendarConfig": h.config, "now": h.now}
	for k, v := range extra {
		q[k] = v
	}
	return h.e.Run(q)
}
func (h *harness) must(op string, extra Object) any {
	h.t.Helper()
	v, err := h.run(op, extra)
	if err != nil {
		h.t.Fatal(op, err)
	}
	return v
}
func (h *harness) create(input Object) Object {
	h.t.Helper()
	return object(h.must("create", Object{"input": input}))
}
func (h *harness) update(id any, patch Object) Object {
	h.t.Helper()
	return object(h.must("update", Object{"id": id, "patch": patch}))
}
func (h *harness) fs() *fileStore { return h.e.stores[h.root].files }
func (h *harness) restart()       { h.e = NewEngine() }
func (h *harness) write(path string, r Object) {
	h.t.Helper()
	b, err := jsonBytes(r, true)
	if err != nil {
		h.t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(filepath.Join(h.root, path)), 0700); err != nil {
		h.t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(h.root, path), b, 0600); err != nil {
		h.t.Fatal(err)
	}
}
func (h *harness) names(dir string) []os.DirEntry {
	h.t.Helper()
	v, err := os.ReadDir(filepath.Join(h.root, dir))
	if err != nil {
		h.t.Fatal(err)
	}
	return v
}
func (h *harness) assertError(op string, q Object, part string) {
	h.t.Helper()
	_, err := h.run(op, q)
	if err == nil || !strings.Contains(err.Error(), part) {
		h.t.Fatalf("%s: wanted error %q, got %v", op, part, err)
	}
}
func recurrence() Object {
	return Object{"title": "Daily", "dueAt": Object{"year": float64(2026), "month": float64(3), "day": float64(28), "hour": float64(9), "timeZone": "Europe/Athens"}, "recurrence": Object{"frequency": "daily", "count": float64(2)}}
}
func TestInterruptedInitialization(t *testing.T) {
	h := newHarness(t)
	renameFile = func(a, b string) error {
		if filepath.Base(b) == "initialized" {
			return errors.New("interrupted guard")
		}
		return os.Rename(a, b)
	}
	h.assertError("page", nil, "guard")
	renameFile = os.Rename
	h.restart()
	if h.create(Object{"title": "Recovered"})["id"] != float64(1) {
		t.Fatal("allocation reset")
	}
}
func TestOperationPublicationBoundaries(t *testing.T) {
	t.Run("before publication", func(t *testing.T) {
		h := newHarness(t)
		h.must("page", nil)
		renameFile = func(a, b string) error {
			if filepath.Base(filepath.Dir(b)) == "operations" {
				return errors.New("outbox unavailable")
			}
			return os.Rename(a, b)
		}
		h.assertError("create", Object{"input": Object{"title": "Never half commit"}}, "outbox unavailable")
		if len(array(h.must("query", Object{"options": Object{"archived": "all"}}))) != 0 {
			t.Fatal("uncommitted task visible")
		}
	})
	t.Run("after publication", func(t *testing.T) {
		h := newHarness(t)
		h.must("page", nil)
		syncFile = func(f *os.File) error {
			if filepath.Base(f.Name()) == "operations" {
				return errors.New("directory flush interrupted")
			}
			return f.Sync()
		}
		item := h.create(Object{"title": "Published"})
		if h.must("get", Object{"id": item["id"]}) == nil {
			t.Fatal("published task missing")
		}
		syncFile = (*os.File).Sync
		h.restart()
		if got := h.must("get", Object{"id": item["id"]}); !reflect.DeepEqual(got, item) {
			t.Fatal(got, item)
		}
		if len(array(h.must("pending", nil))) != 1 {
			t.Fatal("event lost or duplicated")
		}
	})
}
func TestInterruptedRecurrence(t *testing.T) {
	h := newHarness(t)
	item := h.create(recurrence())
	renameFile = func(a, b string) error {
		if strings.HasSuffix(b, "/active/2.json") {
			return errors.New("child write interrupted")
		}
		return os.Rename(a, b)
	}
	completed := h.update(item["id"], Object{"done": true})
	if completed["done"] != true || object(h.must("successor", Object{"id": item["id"]}))["id"] != float64(2) {
		t.Fatal("logical change not visible")
	}
	if len(h.names("operations")) != 1 {
		t.Fatal("redo record missing")
	}
	h.assertError("create", Object{"input": Object{"title": "wait"}}, "recovery")
	renameFile = os.Rename
	h.restart()
	if len(array(h.must("query", Object{"options": Object{"archived": "all"}}))) != 2 {
		t.Fatal("restart lost successor")
	}
	h.update(item["id"], Object{"done": false})
	h.update(item["id"], Object{"done": true})
	if len(array(h.must("query", Object{"options": Object{"archived": "all"}}))) != 2 || len(h.names("operations")) != 0 {
		t.Fatal("duplicate successor or incomplete recovery")
	}
	events := array(h.must("pending", nil))
	count := 0
	for _, v := range events {
		payload := object(object(object(v)["event"])["payload"])
		if payload["event"] == "created" && payload["todoId"] == float64(2) {
			count++
		}
	}
	if count != 1 {
		t.Fatal("successor created event count", count)
	}
}
func TestInterruptedArchiveMove(t *testing.T) {
	h := newHarness(t)
	item := h.create(Object{"title": "Move"})
	removeFile = func(path string) error {
		if strings.HasSuffix(path, "/active/1.json") {
			return errors.New("busy")
		}
		return os.Remove(path)
	}
	h.update(item["id"], Object{"archived": true})
	if len(array(object(h.must("page", Object{"options": Object{"archived": "all"}}))["items"])) != 1 || len(array(object(h.must("page", nil))["items"])) != 0 {
		t.Fatal("physical copies became multiple logical tasks")
	}
	h.assertError("create", Object{"input": Object{"title": "wait"}}, "recovery")
	removeFile = os.Remove
	h.now += 3001
	if len(array(object(h.must("page", Object{"options": Object{"archived": true}}))["items"])) != 1 {
		t.Fatal("archive lost")
	}
	if _, err := os.Stat(filepath.Join(h.root, "active/1.json")); !os.IsNotExist(err) {
		t.Fatal("old location retained")
	}
	if len(h.names("operations")) != 0 {
		t.Fatal("redo retained")
	}
}
func TestInterruptedDeletion(t *testing.T) {
	h := newHarness(t)
	a := h.create(Object{"title": "A"})
	b := h.create(Object{"title": "Archived dependent", "archived": true, "dependencyIds": []any{a["id"]}})
	removeFile = func(path string) error {
		if strings.HasSuffix(path, "/active/1.json") {
			_ = os.Remove(path)
			return errors.New("interrupted after removal")
		}
		return os.Remove(path)
	}
	if h.must("delete", Object{"id": a["id"]}) != true || h.must("get", Object{"id": a["id"]}) != nil {
		t.Fatal("deletion not logically applied")
	}
	removeFile = os.Remove
	h.restart()
	if h.must("get", Object{"id": a["id"]}) != nil {
		t.Fatal("deleted task returned")
	}
	if len(array(object(h.must("get", Object{"id": b["id"]}))["dependencyIds"])) != 0 {
		t.Fatal("dependent still linked")
	}
	if h.must("delete", Object{"id": a["id"]}) != false || len(h.names("operations")) != 0 {
		t.Fatal("deletion replay failed")
	}
}
func TestExternalEditsAndCorruption(t *testing.T) {
	h := newHarness(t)
	good := h.create(Object{"title": "Good"})
	bad := h.create(Object{"title": "Bad"})
	record, err := h.fs().read("active/1.json", validateTodo)
	if err != nil {
		t.Fatal(err)
	}
	record["title"] = "Externally edited"
	record["extra"] = "preserved"
	h.write("active/1.json", record)
	if object(h.must("get", Object{"id": good["id"]}))["title"] != "Externally edited" {
		t.Fatal("external edit stale")
	}
	if h.update(good["id"], Object{"priority": "high"})["extra"] != "preserved" {
		t.Fatal("unknown data lost")
	}
	_ = os.WriteFile(filepath.Join(h.root, "active/2.json"), []byte("damaged"), 0600)
	h.assertError("get", Object{"id": bad["id"]}, "JSON")
	h.assertError("update", Object{"id": bad["id"], "patch": Object{"title": "repair"}}, "JSON")
	page := object(h.must("page", nil))
	if len(array(page["items"])) != 1 || len(array(page["warnings"])) != 1 {
		t.Fatal(page)
	}
	h.assertError("query", Object{"options": Object{"archived": "all"}}, "JSON")
	_ = os.Rename(filepath.Join(h.root, "active"), filepath.Join(h.root, "offline"))
	h.assertError("page", nil, "directory unavailable")
	b, _ := os.ReadFile(filepath.Join(h.root, "offline/2.json"))
	if string(b) != "damaged" {
		t.Fatal("damaged data overwritten")
	}
}
func TestAllocationAndPermissions(t *testing.T) {
	h := newHarness(t)
	h.now = 1798759800000
	item := h.create(Object{"title": "Task", "done": true})
	h.update(item["id"], Object{"archived": true})
	if len(h.names("archived/2026")) != 1 {
		t.Fatal("archive uses wrong year")
	}
	h.update(item["id"], Object{"archived": false})
	for _, path := range []string{"state.json", "initialized", "active/1.json"} {
		info, err := os.Stat(filepath.Join(h.root, path))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatal(path, info, err)
		}
	}
	for _, dir := range []string{"active", "archived", "operations", "outbox"} {
		info, _ := os.Stat(filepath.Join(h.root, dir))
		if info.Mode().Perm() != 0700 {
			t.Fatal(dir)
		}
	}
	h.must("delete", Object{"id": item["id"]})
	ids, err := h.fs().allocate(5, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.restart()
	if number(h.create(Object{"title": "Next"})["id"]) <= number(ids[len(ids)-1]) {
		t.Fatal("ID reused")
	}
	_ = os.WriteFile(filepath.Join(h.root, "state.json"), []byte("bad"), 0600)
	h.restart()
	h.assertError("create", Object{"input": Object{"title": "Wait"}}, "JSON")
}
func TestNoUnrelatedArchiveBodies(t *testing.T) {
	h := newHarness(t)
	for i := 0; i < 12; i++ {
		h.create(Object{"title": "History", "archived": true})
	}
	item := h.create(Object{"title": "Active"})
	original := readRecord
	readRecord = func(path string, validate func(Object) error) (Object, error) {
		if strings.Contains(path, "/archived/") && strings.HasSuffix(path, ".json") {
			t.Error("unrelated archive body read", path)
		}
		return original(path, validate)
	}
	h.must("page", nil)
	h.must("get", Object{"id": item["id"]})
	h.update(item["id"], Object{"title": "Edited", "done": true})
	h.create(Object{"title": "Another"})
	h.must("delete", Object{"id": item["id"]})
}
func TestSymlinksAndConflictingCopies(t *testing.T) {
	h := newHarness(t)
	item := h.create(Object{"title": "Canonical"})
	path := filepath.Join(h.root, "active/1.json")
	record, err := h.fs().read("active/1.json", validateTodo)
	if err != nil {
		t.Fatal(err)
	}
	other := copyObject(record)
	other["title"] = "Conflict"
	h.write("archived/2026/1.json", other)
	h.assertError("get", Object{"id": item["id"]}, "Conflicting todo copies")
	_ = os.Remove(filepath.Join(h.root, "archived/2026/1.json"))
	_ = os.Rename(path, filepath.Join(h.root, "outside.json"))
	_ = os.Symlink(filepath.Join(h.root, "outside.json"), path)
	h.assertError("query", Object{"options": Object{"archived": "all"}}, "")
	_ = os.Remove(path)
	_ = os.WriteFile(filepath.Join(h.root, "active/renamed.json"), []byte("{}"), 0600)
	warnings := array(object(h.must("page", nil))["warnings"])
	if len(warnings) != 2 || !strings.Contains(fmt.Sprint(warnings), "filename") || !strings.Contains(fmt.Sprint(warnings), "Todo 1 is unavailable") {
		t.Fatal("invalid filename and missing known record must both remain visible", warnings)
	}
	h.assertError("query", Object{"options": Object{"archived": "all"}}, "filename")
}
func TestDeliveredReceiptSurvivesReplay(t *testing.T) {
	h := newHarness(t)
	h.create(Object{"title": "Receipt"})
	entry := object(array(h.must("pending", nil))[0])
	id := object(entry["event"])["id"]
	h.must("delivered", Object{"id": id})
	if err := h.fs().commit([]any{}, []any{}, []any{entry}); err != nil {
		t.Fatal(err)
	}
	h.restart()
	if len(array(h.must("pending", nil))) != 0 || h.must("has", Object{"id": id}) != true {
		t.Fatal("delivery receipt overwritten")
	}
}
func TestConcurrentEditsDuringRecurrence(t *testing.T) {
	t.Run("dependency recheck", func(t *testing.T) {
		h := newHarness(t)
		dependency := h.create(Object{"title": "Dependency", "done": true})
		original := calendarExecute
		calendarExecute = func(ctx context.Context, b calendar.Request, c calendar.Config) (any, error) {
			if b.Operation == "adjacent" {
				if _, err := h.e.stores[h.root].update(dependency["id"], Object{"done": false}, nil); err != nil {
					t.Fatal(err)
				}
			}
			return original(ctx, b, c)
		}
		input := recurrence()
		input["done"] = true
		input["dependencyIds"] = []any{dependency["id"]}
		h.assertError("create", Object{"input": input}, "blocked")
		if len(array(h.must("query", Object{"options": Object{"archived": "all"}}))) != 1 {
			t.Fatal("blocked task committed")
		}
	})
	t.Run("revision retry", func(t *testing.T) {
		h := newHarness(t)
		item := h.create(recurrence())
		original := calendarExecute
		changed := false
		calendarExecute = func(ctx context.Context, b calendar.Request, c calendar.Config) (any, error) {
			if b.Operation == "adjacent" && !changed {
				changed = true
				if _, err := h.e.stores[h.root].update(item["id"], Object{"description": "Retained"}, nil); err != nil {
					t.Fatal(err)
				}
			}
			return original(ctx, b, c)
		}
		updated := h.update(item["id"], Object{"done": true})
		if updated["description"] != "Retained" || len(array(h.must("query", Object{"options": Object{"archived": "all"}}))) != 2 {
			t.Fatal("concurrent edit lost or duplicate successor")
		}
	})
}

func TestUpdatesKeepNestedInputAndReturnedValuesIsolated(t *testing.T) {
	h := newHarness(t)
	metadata := Object{"nested": []any{Object{"note": "left\u2028right"}}}
	created := h.create(Object{"title": "Original", "metadata": metadata, "tags": []any{"kept"}, "dueAt": "2026-11-06 09:05"})
	before := copyObject(created)
	h.assertError("update", Object{"id": created["id"], "patch": Object{"title": "", "metadata": Object{"replacement": true}}}, "title is required")
	if got := h.must("get", Object{"id": created["id"]}); !reflect.DeepEqual(got, before) {
		t.Fatal("failed update changed the stored todo", got)
	}
	updated := h.update(created["id"], Object{"title": "Updated"})
	object(array(object(updated["metadata"])["nested"])[0])["note"] = "mutated"
	array(updated["tags"])[0] = "mutated"
	object(updated["dueAt"])["day"] = float64(1)
	if !reflect.DeepEqual(created, before) || object(array(metadata["nested"])[0])["note"] != "left\u2028right" {
		t.Fatal("update changed an earlier result or caller metadata")
	}
	saved := object(h.must("get", Object{"id": created["id"]}))
	if saved["title"] != "Updated" || !reflect.DeepEqual(saved["metadata"], before["metadata"]) || !reflect.DeepEqual(saved["tags"], before["tags"]) || !reflect.DeepEqual(saved["dueAt"], before["dueAt"]) {
		t.Fatal("returned values share state with storage", saved)
	}
}

func TestOutboxPrunesAsItStreams(t *testing.T) {
	h := newHarness(t)
	for i := 0; i < 4; i++ {
		id := fmt.Sprintf("stream:%d", i)
		h.must("enqueue", Object{"event": Object{"id": id, "kind": "todo", "occurredAt": float64(1000), "payload": Object{"body": strings.Repeat("x", 64*1024)}}})
		h.must("delivered", Object{"id": id})
	}
	names := h.names("outbox")
	read := readRecord
	seen := 0
	readRecord = func(path string, validate func(Object) error) (Object, error) {
		if strings.Contains(path, "/outbox/") {
			if seen > 0 {
				if _, err := os.Stat(filepath.Join(h.root, "outbox", names[seen-1].Name())); !os.IsNotExist(err) {
					t.Error("previous payload was retained instead of processed before the next read")
				}
			}
			seen++
		}
		return read(path, validate)
	}
	if h.must("prune", Object{"at": float64(1001)}) != float64(4) || seen != 4 {
		t.Fatal("pruning did not stream all records", seen)
	}
}

func TestDateWorkYieldsToReadsAndConcurrentEdits(t *testing.T) {
	h := newHarness(t)
	item := h.create(recurrence())
	original := calendarExecute
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	calendarExecute = func(ctx context.Context, b calendar.Request, c calendar.Config) (any, error) {
		if b.Operation == "adjacent" {
			once.Do(func() { close(entered); <-release })
		}
		return original(ctx, b, c)
	}
	input, _ := jsonBytes(Object{"op": "update", "directory": h.root, "calendarConfig": h.config, "now": float64(1000), "id": item["id"], "patch": Object{"done": true}}, false)
	completion := h.e.Dispatch(input)
	<-entered
	fast := make(chan error, 1)
	go func() {
		read, err := h.e.Run(Object{"op": "get", "directory": h.root, "now": float64(2000), "id": item["id"]})
		if err == nil && object(read)["done"] != false {
			err = errors.New("unfinished completion became visible")
		}
		if err == nil {
			_, err = h.e.Run(Object{"op": "update", "directory": h.root, "calendarConfig": h.config, "now": float64(2000), "id": item["id"], "patch": Object{"description": "Concurrent edit"}})
		}
		fast <- err
	}()
	select {
	case err := <-fast:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(2 * time.Second):
		t.Error("date work blocked reads/edits")
	}
	close(release)
	var reply Object
	if err := decode(<-completion, &reply); err != nil || reply["error"] != nil {
		t.Fatal(reply, err)
	}
	result := object(reply["value"])
	if result["description"] != "Concurrent edit" || result["updatedAt"] != float64(2000) {
		t.Fatal("revision retry lost edit or caller clock", result)
	}
	if len(array(h.must("query", Object{"options": Object{"archived": "all"}}))) != 2 {
		t.Fatal("concurrent completion duplicated successor")
	}
}

func TestFreshStoreDurablyCreatesAncestors(t *testing.T) {
	h := newHarness(t)
	base := t.TempDir()
	h.root = filepath.Join(base, "fresh", "todos")
	original := syncFile
	seen := map[string]bool{}
	syncFile = func(f *os.File) error {
		info, err := f.Stat()
		if err != nil {
			return err
		}
		if info.IsDir() {
			seen[f.Name()] = true
		}
		return original(f)
	}
	h.create(Object{"title": "durable task"})
	for _, path := range []string{base, filepath.Join(base, "fresh"), h.root} {
		if !seen[path] {
			t.Fatalf("new store ancestor was not flushed: %s; saw %v", path, seen)
		}
	}
	if seen[filepath.Dir(base)] {
		t.Fatal("flushed outside the established initialization boundary")
	}
}
func TestFreshStoreInitializationRetriesBeforeAcceptingTask(t *testing.T) {
	h := newHarness(t)
	base := t.TempDir()
	h.root = filepath.Join(base, "fresh", "todos")
	original := syncFile
	failure := errors.New("parent unavailable")
	syncFile = func(f *os.File) error {
		if f.Name() == base {
			return failure
		}
		return original(f)
	}
	if _, err := h.run("create", Object{"input": Object{"title": "retained request"}}); !errors.Is(err, failure) {
		t.Fatal("accepted a task before confirming its store directory", err)
	}
	if _, err := os.Stat(filepath.Join(h.root, "initialized")); !os.IsNotExist(err) {
		t.Fatal("failed preparation initialized the store", err)
	}
	syncFile = original
	task := h.create(Object{"title": "retained request"})
	if task["id"] != float64(1) {
		t.Fatal("failed initialization consumed an ID", task)
	}
	items := array(h.must("query", Object{"options": Object{"archived": "all"}}))
	if len(items) != 1 {
		t.Fatal("initialization retry duplicated work", items)
	}
}
