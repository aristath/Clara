package sounds

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestApplicationRetainsPositiveCatalogAndLibraryObservations(t *testing.T) {
	q := scope(t)
	a := NewApplication()
	request := func(op string, args ...any) *j.Object {
		t.Helper()
		return a.Call(context.Background(), q.Copy().Merge(j.New("op", op)).Merge(j.New(args...)))
	}
	prepared := request("prepare-save", "value", catalogInput(t))
	if prepared.Has("error") {
		t.Fatal(prepared)
	}
	plan := prepared.Get("result")
	if reply := request("publish", "plan", plan); reply.Has("error") {
		t.Fatal(reply)
	}
	checkpoint := a.Checkpoint()
	path := filepath.Join(str(q.Get("userDir")), "sound-library.json")
	mustTest(t, os.Remove(path))
	if reply := request("publish", "plan", plan); !reply.Has("error") {
		t.Fatal("original absent-file plan weakened newer publication observation")
	}
	replacement := NewApplication()
	replacement.Observe(checkpoint)
	if reply := replacement.Call(context.Background(), q.Copy().Merge(j.New("op", "load"))); !reply.Has("error") {
		t.Fatal("owner replacement forgot known catalog")
	}
	mustTest(t, os.WriteFile(path, []byte(str(obj(plan).Get("after"))), 0600))
	root := str(q.Get("libraryRoot"))
	mustTest(t, os.Rename(root, root+"-held"))
	mustTest(t, os.Mkdir(root, 0700))
	if reply := replacement.Call(context.Background(), q.Copy().Merge(j.New("op", "load"))); !reply.Has("error") {
		t.Fatal("owner replacement accepted replacement library")
	}
	mustTest(t, os.Remove(root))
	mustTest(t, os.Rename(root+"-held", root))
	if reply := replacement.Call(context.Background(), q.Copy().Merge(j.New("op", "load"))); reply.Has("error") {
		t.Fatal("original catalog failed to recover", reply)
	}
}
