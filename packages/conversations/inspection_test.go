package conversations

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func inspectionFixture(t *testing.T, selectCase func(*Object) bool) (*Object, *Object, string) {
	t.Helper()
	data, err := os.ReadFile("testdata/inspector-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(value)
	var selected *Object
	for _, entry := range arr(fixture.Get("cases")) {
		if selectCase(obj(entry)) {
			selected = obj(entry)
			break
		}
	}
	if selected == nil {
		t.Fatal("Required predecessor case missing")
	}
	root := t.TempDir()
	files := obj(obj(fixture.Get("states")).Get(str(selected.Get("state"))))
	for _, key := range files.Keys() {
		path := filepath.Join(root, filepath.FromSlash(key))
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		body, err := base64.StdEncoding.DecodeString(str(files.Get(key)))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	directory := filepath.Join(root, "clara", "chats")
	row, err := Read(directory, "thought")
	if err != nil {
		t.Fatal(err)
	}
	primary := str(obj(obj(obj(obj(obj(row.Get("chat")).Get("metadata")).Get("meta")).Get("innerThought")).Get("source")).Get("userId"))
	request := New("op", "autonomy", "action", "inspect", "command", selected.Get("name"), "directory", directory, "sourceDirectory", filepath.Join(root, primary, "chats"), "scheduleDirectory", filepath.Join(root, "clara"), "primaryUserId", primary, "unlocked", selected.Get("unlocked"))
	args := arr(selected.Get("args"))
	if len(args) > 0 {
		request.Set("id", args[0])
	}
	if len(args) > 1 {
		request.Set("key", args[1])
	}
	return request, selected, root
}
func inspectionDisk(t *testing.T, root string) string {
	t.Helper()
	state := New()
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		value := New("mode", int(info.Mode()))
		if !entry.IsDir() {
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			value.Set("hash", fmt.Sprintf("%x", sha256.Sum256(data)))
			fingerprint, err := Fingerprint(path)
			if err != nil {
				return err
			}
			value.Set("fingerprint", fingerprint)
		}
		state.Set(path, value)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(Encode(state))
}
func TestInspectionReadOnlyConcurrentViews(t *testing.T) {
	request, selected, root := inspectionFixture(t, func(row *Object) bool {
		return row.Get("name") == "detail" && len(arr(obj(row.Get("value")).Get("jobs"))) > 0
	})
	before := inspectionDisk(t, root)
	var wg sync.WaitGroup
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reply := obj(autonomy(request))
			if reply.Get("error") != nil {
				t.Error(reply.Get("error"))
				return
			}
			if !j.DeepEqual(obj(reply.Get("value")).Without("pendingRunIds"), selected.Get("value")) {
				t.Error("Native stored view differs from actual TS fixture")
			}
		}()
	}
	wg.Wait()
	if after := inspectionDisk(t, root); after != before {
		t.Fatal("Inspection changed canonical files or metadata")
	}
}
func TestInspectionKnownDirectoryRestoration(t *testing.T) {
	request, _, root := inspectionFixture(t, func(row *Object) bool { return row.Get("name") == "sessions" })
	reply := obj(autonomy(request))
	if reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	request.Set("guard", reply.Get("guard"))
	path := str(request.Get("directory"))
	saved := filepath.Join(root, "unavailable")
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	failed := obj(autonomy(request))
	if failed.Get("error") == nil || failed.Get("storage") != true {
		t.Fatal("Known unavailable directory became empty inspection")
	}
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	before := inspectionDisk(t, root)
	restored := obj(autonomy(request))
	if restored.Get("error") != nil {
		t.Fatal(restored.Get("error"))
	}
	if !j.DeepEqual(restored.Get("value"), reply.Get("value")) {
		t.Fatal("Restored storage did not resume the same view")
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Inspection recovery wrote files")
	}
}

func TestInspectionScheduleObservationDoesNotConfirmPublication(t *testing.T) {
	request, _, root := inspectionFixture(t, func(row *Object) bool {
		return row.Get("name") == "detail" && obj(obj(row.Get("value")).Get("schedule")).Get("nextWakeAt") == float64(100)
	})
	before := inspectionDisk(t, root)
	reply := obj(autonomy(request))
	if reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	path := filepath.Join(root, "clara/autonomy/generic.json")
	guard := obj(reply.Get("guard"))
	if obj(guard.Get("files")).Get(path) != true {
		t.Fatal("Read-only observation must remember availability without confirming publication")
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Read-only schedule inspection changed files")
	}
	owner := &autonomyRequest{q: New(), guard: guard}
	if _, err := owner.readSchedule(path); err != nil {
		t.Fatal(err)
	}
	if !isString(obj(guard.Get("files")).Get(path)) {
		t.Fatal("Normal owner read did not confirm the unconfirmed observation")
	}
}
