package store

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func testStore(t *testing.T) *store {
	t.Helper()
	config, err := filepath.Abs("../../../data/calendar.json")
	if err != nil {
		t.Fatal(err)
	}
	return &store{files: &fileStore{root: t.TempDir(), now: func() float64 { return 10000 }}, configPath: config}
}
func testInput() Object {
	return Object{"title": "Appointment", "at": "2026-12-31T23:00:00Z", "duration": "PT2H"}
}
func reopened(s *store) *store {
	return &store{files: &fileStore{root: s.files.root, now: s.files.now}, configPath: s.configPath}
}
func create(t *testing.T, s *store) Object {
	t.Helper()
	v, err := s.create(testInput(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return v
}
func pending(t *testing.T, s *store) []any {
	t.Helper()
	v, err := s.outbox("pending", Object{"at": float64(10000)})
	if err != nil {
		t.Fatal(err)
	}
	return array(v)
}
func checkOperations(t *testing.T, s *store, empty bool) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(s.files.root, "operations"))
	if err != nil {
		t.Fatal(err)
	}
	if (len(entries) == 0) != empty {
		t.Fatalf("operations=%d, want empty=%v", len(entries), empty)
	}
}

func TestRecoveryUsesOnlyValidCanonicalRevisions(t *testing.T) {
	for _, scenario := range []string{"invalid newer record", "repair interrupted", "valid newer record"} {
		t.Run(scenario, func(t *testing.T) {
			s := testStore(t)
			item := create(t, s)
			record, err := s.files.get(item["id"])
			if err != nil {
				t.Fatal(err)
			}
			redo := copyObject(record)
			redo["title"], redo["revision"] = "Recovered", float64(1)
			canonical := copyObject(record)
			canonical["title"], canonical["revision"] = false, float64(2)
			want := redo
			if scenario == "valid newer record" {
				canonical["title"] = "Newer valid edit"
				want = canonical
			}
			path, err := eventPath(item["id"])
			if err != nil {
				t.Fatal(err)
			}
			data, err := jsonBytes(canonical, false)
			if err != nil {
				t.Fatal(err)
			}
			if err = os.WriteFile(filepath.Join(s.files.root, path), data, 0600); err != nil {
				t.Fatal(err)
			}
			id := uuid()
			op := Object{"revision": float64(0), "id": id, "createdAt": float64(10000), "writes": []any{redo}, "deletes": []any{}, "events": []any{}}
			if _, err = s.files.write("operations/"+id+".json", op, validateOperation); err != nil {
				t.Fatal(err)
			}
			s = reopened(s)
			if scenario == "repair interrupted" {
				original := renameFile
				t.Cleanup(func() { renameFile = original })
				renameFile = func(old, path string) error {
					if strings.Contains(path, "/items/") {
						return errors.New("repair temporarily unavailable")
					}
					return original(old, path)
				}
				got, err := s.files.get(item["id"])
				if err != nil || !reflect.DeepEqual(got, redo) {
					t.Fatalf("pending change lost during repair: %v %v", got, err)
				}
				checkOperations(t, s, false)
				renameFile = original
				s = reopened(s)
			}
			got, err := s.files.get(item["id"])
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("wrong recovered value: %v %v; want %v", got, err, want)
			}
			checkOperations(t, s, true)
			if got, err = reopened(s).files.get(item["id"]); err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("recovery did not survive reopening: %v %v", got, err)
			}
		})
	}
}

// These replace the predecessor's spies on the TypeScript filesystem owner.
func TestRecoveryAfterRecordPublicationFailure(t *testing.T) {
	s := testStore(t)
	original := renameFile
	renameFile = func(old, path string) error {
		if strings.Contains(path, "/items/") {
			return errors.New("disk temporarily unavailable")
		}
		return original(old, path)
	}
	t.Cleanup(func() { renameFile = original })
	item := create(t, s)
	// A returned mutation must not share nested data with the pending redo record.
	saved := copyObject(item)
	object(item["at"])["year"] = float64(1900)
	item = saved
	v, err := s.files.get(item["id"])
	if err != nil || !reflect.DeepEqual(publicItem(v), item) {
		t.Fatalf("logical value lost: %v %v", v, err)
	}
	checkOperations(t, s, false)
	if _, err = s.update(item["id"], Object{"title": "Wait"}, nil); err == nil || !strings.Contains(err.Error(), "awaiting storage recovery") {
		t.Fatal(err)
	}
	renameFile = original
	s = reopened(s)
	v, err = s.files.get(item["id"])
	if err != nil || !reflect.DeepEqual(publicItem(v), item) {
		t.Fatalf("replay lost value: %v %v", v, err)
	}
	checkOperations(t, s, true)
	if len(pending(t, s)) != 1 || len(pending(t, reopened(s))) != 1 {
		t.Fatal("replay must retain exactly one mutation event")
	}
}
func TestRecoveryAfterInterruptedDelete(t *testing.T) {
	s := testStore(t)
	item := create(t, s)
	original := removeFile
	removeFile = func(path string) error {
		if strings.Contains(path, "/items/") {
			if err := original(path); err != nil {
				return err
			}
			return errors.New("interrupted delete")
		}
		return original(path)
	}
	t.Cleanup(func() { removeFile = original })
	deleted, err := s.delete(item["id"], nil)
	if err != nil || !deleted {
		t.Fatalf("delete=%v %v", deleted, err)
	}
	if v, err := s.files.get(item["id"]); err != nil || v != nil {
		t.Fatalf("logical deletion lost: %v %v", v, err)
	}
	checkOperations(t, s, false)
	removeFile = original
	s = reopened(s)
	if v, err := s.files.get(item["id"]); err != nil || v != nil {
		t.Fatalf("replay resurrected event: %v %v", v, err)
	}
	if v, err := s.files.deletedAt(item["id"]); err != nil || v != float64(10000) {
		t.Fatalf("deletion time=%v %v", v, err)
	}
	if len(pending(t, s)) != 2 {
		t.Fatal("create and delete each need one event")
	}
	checkOperations(t, s, true)
}
func TestRejectsMutationBeforeDurableOperation(t *testing.T) {
	s := testStore(t)
	original := renameFile
	renameFile = func(old, path string) error {
		if strings.Contains(path, "/operations/") {
			return errors.New("outbox unavailable")
		}
		return original(old, path)
	}
	t.Cleanup(func() { renameFile = original })
	if _, err := s.create(testInput(), nil); err == nil || err.Error() != "outbox unavailable" {
		t.Fatal(err)
	}
	result, err := s.query(nil)
	if err != nil || len(array(result["items"])) != 0 {
		t.Fatalf("half-committed event: %v %v", result, err)
	}
	if len(pending(t, s)) != 0 {
		t.Fatal("half-committed outbox")
	}
	renameFile = original
	if create(t, s)["id"] != float64(2) {
		t.Fatal("reserved ID must not be reused")
	}
}
func TestDirectoryFlushFailures(t *testing.T) {
	for _, target := range []string{"state", "items", "outbox", "operations"} {
		t.Run(target, func(t *testing.T) {
			s := testStore(t)
			if err := s.files.ensure(); err != nil {
				t.Fatal(err)
			}
			original := syncFile
			seen := false
			syncFile = func(f *os.File) error {
				info, err := f.Stat()
				if err != nil {
					return err
				}
				match := info.IsDir() && (target == "state" && f.Name() == s.files.root || target == "items" && strings.Contains(f.Name(), "/items/") || target == "outbox" && filepath.Base(f.Name()) == "outbox" || target == "operations" && filepath.Base(f.Name()) == "operations")
				if match {
					seen = true
					return errors.New("directory flush unavailable")
				}
				return original(f)
			}
			t.Cleanup(func() { syncFile = original })
			item, err := s.create(testInput(), nil)
			if !seen {
				t.Fatal("failure was not exercised")
			}
			if target == "state" {
				if err == nil || !strings.Contains(err.Error(), "reservation is incomplete") {
					t.Fatal(err)
				}
				syncFile = original
				if create(t, s)["id"] != float64(2) {
					t.Fatal("uncertain reservation reused")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			syncFile = original
			s = reopened(s)
			value, err := s.files.get(item["id"])
			if err != nil || !reflect.DeepEqual(publicItem(value), item) {
				t.Fatalf("published value lost: %v %v", value, err)
			}
			if len(pending(t, s)) != 1 {
				t.Fatal("receipt lost or duplicated")
			}
			checkOperations(t, s, true)
		})
	}
}
func TestDamagedOperationCannotBecomeAuthoritativeAbsence(t *testing.T) {
	s := testStore(t)
	item := create(t, s)
	path := filepath.Join(s.files.root, "operations", "11111111-1111-4111-8111-111111111111.json")
	if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	s = reopened(s)
	if _, err := s.files.get(float64(99)); err == nil || !strings.Contains(err.Error(), "absence cannot be confirmed") {
		t.Fatal(err)
	}
	if _, err := s.files.snapshot(true); err == nil || !strings.Contains(err.Error(), "Complete event snapshot unavailable") {
		t.Fatal(err)
	}
	result, err := s.query(nil)
	if err != nil || len(array(result["items"])) != 1 || len(array(result["warnings"])) == 0 {
		t.Fatalf("partial result: %v %v", result, err)
	}
	if _, err = s.update(item["id"], Object{"title": "Wait"}, nil); err == nil || !strings.Contains(err.Error(), "awaiting storage recovery") {
		t.Fatal(err)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	s.files.now = func() float64 { return 13001 }
	if _, err = s.files.snapshot(true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.update(item["id"], Object{"title": "Repaired"}, nil); err != nil {
		t.Fatal(err)
	}
}
func TestSnapshotCacheAndIndependentHandles(t *testing.T) {
	s := testStore(t)
	item := create(t, s)
	if _, err := s.query(nil); err != nil {
		t.Fatal(err)
	}
	path, _ := eventPath(item["id"])
	if err := os.WriteFile(filepath.Join(s.files.root, path), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := s.query(nil)
	if err != nil || len(array(result["items"])) != 1 {
		t.Fatalf("warm cache: %v %v", result, err)
	}
	result, err = reopened(s).query(nil)
	if err != nil || len(array(result["items"])) != 0 || len(array(result["warnings"])) == 0 {
		t.Fatalf("cold cache: %v %v", result, err)
	}
	if _, err := s.files.snapshot(true); err == nil {
		t.Fatal("strict snapshot trusted stale cache")
	}
}
func TestSecureRecordsAndPermissions(t *testing.T) {
	s := testStore(t)
	item := create(t, s)
	path, _ := eventPath(item["id"])
	full := filepath.Join(s.files.root, path)
	for _, name := range []string{full, filepath.Join(s.files.root, "state.json")} {
		info, err := os.Stat(name)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0600 {
			t.Fatalf("%s permissions %o", name, info.Mode().Perm())
		}
	}
	for _, name := range []string{"items", "items/0000", "operations", "outbox", "deleted"} {
		info, err := os.Stat(filepath.Join(s.files.root, name))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0700 {
			t.Fatalf("%s permissions %o", name, info.Mode().Perm())
		}
	}
	outside := filepath.Join(t.TempDir(), "outside.json")
	data, err := os.ReadFile(full)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(outside, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(full); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(outside, full); err != nil {
		t.Fatal(err)
	}
	if _, err = s.files.get(item["id"]); err == nil {
		t.Fatal("followed symlink record")
	}
	if err = s.files.remove(path); err == nil {
		t.Fatal("deleted symlink record")
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != string(data) {
		t.Fatal("modified external record")
	}
}
func TestOutboxReadFailuresAreIsolatedButMutationFailuresPropagate(t *testing.T) {
	s := testStore(t)
	for _, id := range []string{"bad", "good"} {
		if _, err := s.outbox("enqueue", Object{"event": Object{"id": id, "kind": "calendar", "occurredAt": float64(1), "payload": Object{}}, "createdAt": float64(1)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(s.files.root, outboxPath("bad")), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if rows := pending(t, s); len(rows) != 1 || object(object(rows[0])["event"])["id"] != "good" {
		t.Fatal(rows)
	}
	if _, err := s.outbox("delivered", Object{"id": "good", "at": float64(2)}); err != nil {
		t.Fatal(err)
	}
	original := removeFile
	removeFile = func(path string) error {
		if strings.Contains(path, "/outbox/") {
			return errors.New("cannot remove receipt")
		}
		return original(path)
	}
	t.Cleanup(func() { removeFile = original })
	if _, err := s.outbox("prune", Object{"at": float64(3)}); err == nil || err.Error() != "cannot remove receipt" {
		t.Fatal(err)
	}
}

func TestOutboxWarningsIncludeFailureReason(t *testing.T) {
	s := testStore(t)
	for _, id := range []string{"good", "broken", "mismatched"} {
		_, err := s.outbox("enqueue", Object{"event": Object{"id": id, "kind": "calendar", "occurredAt": float64(1), "payload": Object{}}, "createdAt": float64(1)})
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(s.files.root, outboxPath("broken")), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	row, err := s.files.read(outboxPath("mismatched"), validateOutbox)
	if err != nil {
		t.Fatal(err)
	}
	object(row["event"])["id"] = "different"
	if _, err = s.files.write(outboxPath("mismatched"), row, validateOutbox); err != nil {
		t.Fatal(err)
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	original := os.Stderr
	os.Stderr = writer
	defer func() { os.Stderr = original; writer.Close(); reader.Close() }()
	rows := pending(t, s)
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	output, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || object(object(rows[0])["event"])["id"] != "good" {
		t.Fatal(rows)
	}
	for id, reason := range map[string]string{"broken": "Unreadable event JSON", "mismatched": "Event outbox identity mismatch"} {
		message := "Event outbox " + filepath.Base(outboxPath(id)) + " unavailable; retrying on the next poll " + reason
		if !strings.Contains(string(output), message) {
			t.Fatalf("missing diagnostic %q in %s", message, output)
		}
	}
}
