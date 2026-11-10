package conversations

import (
	"crypto/sha256"

	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func inspectionFixture(t *testing.T, command string, autonomous bool) (*Object, string) {
	t.Helper()
	root := t.TempDir()
	directory := filepath.Join(root, "clara", "chats")
	chat := testChat()
	id := "thought"
	meta := New("system", New("kind", "inner_thought", "ownerUserId", "clara"), "innerThought", New("status", "active", "source", New("userId", "user-1", "sessionId", "source")))
	if autonomous {
		id = "own-time"
		meta = New("system", New("kind", "autonomy", "autonomyKind", "generic", "ownerUserId", "clara"))
		if err := os.MkdirAll(filepath.Join(root, "clara", "autonomy"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "clara", "autonomy", "generic.json"), []byte(`{"nextWakeAt":100,"completedAt":20,"lastRestMinutes":30,"cycle":null}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	obj(chat.Get("metadata")).Merge(New("id", id, "meta", meta))
	obj(arr(chat.Get("messages"))[0]).Set("session_id", id)
	if _, err := Write(directory, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	source := testChat()
	obj(source.Get("metadata")).Set("id", "source")
	obj(arr(source.Get("messages"))[0]).Set("session_id", "source")
	if _, err := Write(filepath.Join(root, "user-1", "chats"), source, true, "", ""); err != nil {
		t.Fatal(err)
	}
	return New("op", "autonomy", "action", "inspect", "command", command, "id", id, "directory", directory, "sourceDirectory", filepath.Join(root, "user-1", "chats"), "scheduleDirectory", filepath.Join(root, "clara"), "primaryUserId", "user-1", "unlocked", New()), root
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
	request, root := inspectionFixture(t, "detail", false)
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
			if obj(obj(reply.Get("value")).Get("session")).Get("id") != "thought" || len(arr(obj(reply.Get("value")).Get("messages"))) != 1 {
				t.Error("inspection lost the current session or its message")
			}
		}()
	}
	wg.Wait()
	if after := inspectionDisk(t, root); after != before {
		t.Fatal("Inspection changed canonical files or metadata")
	}
}
func TestInspectionKnownDirectoryRestoration(t *testing.T) {
	request, root := inspectionFixture(t, "sessions", false)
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
	request, root := inspectionFixture(t, "detail", true)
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
