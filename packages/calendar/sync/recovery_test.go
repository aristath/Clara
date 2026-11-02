package calendarsync

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	events "github.com/aristath/go-calendar/store"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func fixtureEngine(t *testing.T) (*Engine, func(string, ...any) *j.Object, func(string, ...any) any, string) {
	t.Helper()
	root := t.TempDir()
	config, err := filepath.Abs("../../../data/calendar.json")
	require(t, err)
	owner := events.NewEngine()
	event := func(q Object) (any, error) {
		q["directory"] = filepath.Join(root, "events")
		q["handle"] = "recovery"
		q["calendarConfig"] = config
		q["now"] = float64(1793268000000)
		return owner.Run(q)
	}
	engine := NewEngine(event)
	var guard any
	run := func(op string, fields ...any) *j.Object {
		q := j.New("op", op, "directory", filepath.Join(root, "events"), "handle", "recovery", "syncDirectory", filepath.Join(root, "sync"), "calendarConfig", config, "calendar", "main", "defaultCalendar", "main", "now", float64(1793268000000), "guard", guard).Merge(j.New(fields...))
		var input Object
		require(t, j.Unmarshal(j.Encode(q), &input))
		reply := obj(ordered(engine.Run(input)))
		guard = reply.Get("guard")
		return reply
	}
	query := func(op string, fields ...any) any {
		q := j.New("op", op).Merge(j.New(fields...))
		var input Object
		require(t, j.Unmarshal(j.Encode(q), &input))
		value, err := event(input)
		require(t, err)
		return ordered(value)
	}
	return engine, run, query, root
}
func success(t *testing.T, reply *j.Object) any {
	t.Helper()
	if reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	return reply.Get("result")
}
func firstItem(t *testing.T, run func(string, ...any) *j.Object, remote []any) *j.Object {
	t.Helper()
	scan := obj(success(t, run("scan", "snapshot", j.New("writable", true, "events", remote))))
	if len(arr(scan.Get("errors"))) != 0 {
		t.Fatal(scan.Get("errors"))
	}
	items := arr(scan.Get("items"))
	if len(items) == 0 {
		t.Fatal("missing sync item")
	}
	return obj(items[0])
}
func TestPublicationFailuresRetainTheSamePendingEffect(t *testing.T) {
	for _, phase := range []string{"file", "directory"} {
		t.Run(phase, func(t *testing.T) {
			engine, run, event, root := fixtureEngine(t)
			event("create", "input", j.New("title", "Lunch", "at", "2026-10-29T12:00", "duration", "PT1H"))
			item := firstItem(t, run, []any{})
			engine.write = func(path string, data []byte, _ bool) (bool, error) {
				flushes := 0
				return storage.AtomicWrite(path, data, storage.Rename, func(f *os.File) error {
					flushes++
					if (phase == "file" && flushes == 1) || (phase == "directory" && flushes == 2) {
						return syscall.ENOSPC
					}
					return f.Sync()
				})
			}
			if reply := run("step", "item", item, "writable", true); !reply.Has("error") {
				t.Fatal("failed publication reported success")
			}
			paths, err := filepath.Glob(filepath.Join(root, "sync", "*", "*.json"))
			require(t, err)
			if (len(paths) == 1) != (phase == "directory") {
				t.Fatal("incorrect publication visibility")
			}
			engine.write = storage.WriteFile
			item = firstItem(t, run, []any{})
			write := obj(success(t, run("step", "item", item, "writable", true)))
			if write == nil || len(arr(write.Get("components"))) != 1 {
				t.Fatal("pending effect lost")
			}
			success(t, run("ack", "item", item, "write", write, "response", j.New("version", "v1", "components", write.Get("components"))))
			if len(arr(event("snapshot"))) != 1 {
				t.Fatal("recovery duplicated local create")
			}
		})
	}
}
func TestAnAppliedAcknowledgementNeedsDirectoryConfirmation(t *testing.T) {
	engine, run, event, root := fixtureEngine(t)
	event("create", "input", j.New("title", "Lunch", "at", "2026-10-29T12:00", "duration", "PT1H"))
	item := firstItem(t, run, []any{})
	write := obj(success(t, run("step", "item", item, "writable", true)))
	engine.write = func(path string, data []byte, _ bool) (bool, error) {
		flushes := 0
		return storage.AtomicWrite(path, data, storage.Rename, func(f *os.File) error {
			flushes++
			if flushes == 2 {
				return syscall.ENOSPC
			}
			return f.Sync()
		})
	}
	response := j.New("version", "v1", "components", write.Get("components"))
	if reply := run("ack", "item", item, "write", write, "response", response); !reply.Has("error") {
		t.Fatal("flush failure was acknowledged")
	}
	paths, err := filepath.Glob(filepath.Join(root, "sync", "*", "*.json"))
	require(t, err)
	before, err := os.Stat(paths[0])
	require(t, err)
	engine.write = storage.WriteFile
	engine.flush = func(string) error { return syscall.ENOSPC }
	snapshot := j.New("writable", true, "events", []any{j.New("uid", item.Get("uid")).Merge(response)})
	scan := obj(success(t, run("scan", "snapshot", snapshot)))
	if len(arr(scan.Get("errors"))) == 0 || len(arr(scan.Get("items"))) != 0 {
		t.Fatal("unconfirmed directory became authoritative")
	}
	confirmed := 0
	engine.flush = func(path string) error { confirmed++; return storage.FlushDirectory(path, (*os.File).Sync) }
	item = firstItem(t, run, arr(snapshot.Get("events")))
	if success(t, run("step", "item", item, "writable", true)) != nil {
		t.Fatal("confirmed write was repeated")
	}
	if confirmed == 0 {
		t.Fatal("directory confirmation was skipped")
	}
	after, err := os.Stat(paths[0])
	require(t, err)
	if !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("recovery rewrote acknowledged state")
	}
}
func TestNewLocalEditDuringImportRemainsUnacknowledged(t *testing.T) {
	engine, run, event, _ := fixtureEngine(t)
	original := engine.events
	edited := false
	engine.events = func(q Object) (any, error) {
		value, err := original(q)
		if err == nil && q["op"] == "create" && !edited {
			edited = true
			record := obj(ordered(value))
			_, err = original(Object{"op": "update", "id": record.Get("id"), "patch": Object{"title": "New local edit"}})
		}
		return value, err
	}
	components := []any{"BEGIN:VEVENT\r\nUID:cloud\r\nSUMMARY:Imported\r\nDTSTART:20261029T100000Z\r\nDTEND:20261029T110000Z\r\nLAST-MODIFIED:20261029T100000Z\r\nEND:VEVENT\r\n"}
	remote := []any{j.New("uid", "cloud", "version", "v1", "components", components)}
	item := firstItem(t, run, remote)
	success(t, run("step", "item", item, "writable", true))
	if obj(event("get", "id", float64(1))).Get("title") != "New local edit" {
		t.Fatal("concurrent local edit lost")
	}
	item = firstItem(t, run, remote)
	write := obj(success(t, run("step", "item", item, "writable", true)))
	if write == nil || !strings.Contains(str(arr(write.Get("components"))[0]), "SUMMARY:New local edit") {
		t.Fatal("concurrent local edit was acknowledged as imported")
	}
}
func TestMissingLocalRecordCannotBecomeRemoteDeletion(t *testing.T) {
	_, run, event, root := fixtureEngine(t)
	event("create", "input", j.New("title", "Lunch", "at", "2026-10-29T12:00", "duration", "PT1H"))
	item := firstItem(t, run, []any{})
	write := obj(success(t, run("step", "item", item, "writable", true)))
	response := j.New("version", "v1", "components", write.Get("components"))
	success(t, run("ack", "item", item, "write", write, "response", response))
	item = firstItem(t, run, []any{j.New("uid", item.Get("uid")).Merge(response)})
	require(t, os.Remove(filepath.Join(root, "events", "items", "0000", "1.json")))
	reply := run("step", "item", item, "writable", true)
	if result := obj(reply.Get("result")); result != nil && len(arr(result.Get("components"))) == 0 {
		t.Fatal("unavailable local record authorized a remote deletion")
	}
}

func TestConfigurationUsesCalendarOwnerWithoutOpeningEventStorage(t *testing.T) {
	engine := NewEngine(func(Object) (any, error) { t.Fatal("configuration opened event storage"); return nil, nil })
	path := filepath.Join(t.TempDir(), "calendar.json")
	base := j.New("timeZone", "Europe/Athens", "maxRequestBytes", float64(100000), "maxResponseBytes", float64(100000), "pageSize", float64(1000))
	run := func(value *j.Object) *j.Object {
		require(t, os.WriteFile(path, j.Encode(value), 0600))
		return obj(ordered(engine.Run(Object{"op": "config", "calendarConfig": path})))
	}
	if success(t, run(base)) != nil {
		t.Fatal("missing sync configuration did not disable sync")
	}
	config := j.New("server", "evolution", "intervalMs", "60000", "calendars", []any{j.New("uid", "main", "name", "Main")}, "defaultCalendar", "main")
	base.Set("sync", config)
	result := obj(success(t, run(base)))
	if result.Get("intervalMs") != float64(60000) {
		t.Fatal("equivalent interval was not normalized")
	}
	invalid := base.Copy()
	invalid.Set("timeZone", "Invalid/Zone")
	if !run(invalid).Has("error") {
		t.Fatal("calendar timezone validation bypassed")
	}
	for _, malformed := range []any{"not a sync object", j.New("calendars", "not a calendar list"), j.New()} {
		invalid := base.Copy()
		invalid.Set("sync", malformed)
		if !run(invalid).Has("error") {
			t.Fatal("uninterpretable sync configuration silently disabled sync")
		}
	}
	config.Set("defaultCalendar", "missing")
	if !run(base).Has("error") {
		t.Fatal("unknown default calendar admitted")
	}
}
