package lighting

import (
	"bytes"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func require(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func TestDamagedRecordsStayVisibleWithoutPoisoningHealthyAnimations(t *testing.T) {
	directory := t.TempDir()
	require(t, os.WriteFile(filepath.Join(directory, "heartbeat.json"), []byte("damaged"), 0600))
	require(t, syscall.Mkfifo(filepath.Join(directory, "special.json"), 0600))
	library := NewLibrary(directory, nil)
	listed, err := library.List()
	require(t, err)
	if len(array(listed.Get("diagnostics"))) != 2 {
		t.Fatal("missing diagnostics")
	}
	for _, v := range array(listed.Get("animations")) {
		if object(v).Get("name") == "heartbeat" {
			t.Fatal("damaged override silently fell back to builtin")
		}
	}
	if _, err = library.Get("aurora"); err != nil {
		t.Fatal("healthy builtin unavailable")
	}
	if _, err = library.Get("heartbeat"); err == nil || !strings.Contains(err.Error(), "repair") {
		t.Fatal("damaged saved name was hidden")
	}
	data, err := os.ReadFile(filepath.Join(directory, "heartbeat.json"))
	require(t, err)
	if string(data) != "damaged" {
		t.Fatal("read rewrote damaged bytes")
	}
}
func TestObservedLibraryLossOrReplacementCannotBecomeDefaults(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "animations")
	library := NewLibrary(directory, nil)
	_, err := library.List()
	require(t, err)
	p, err := library.Prepare(animationFixture(t))
	require(t, err)
	_, _, err = library.Publish(p)
	require(t, err)
	state := object(j.Clone(library.State))
	require(t, os.Rename(directory, directory+"-retained"))
	if _, err = NewLibrary(directory, state).List(); err == nil {
		t.Fatal("missing observed directory became defaults")
	}
	require(t, os.Mkdir(directory, 0700))
	if _, err = NewLibrary(directory, state).List(); err == nil {
		t.Fatal("replacement directory was admitted")
	}
	require(t, os.Remove(directory))
	require(t, os.Rename(directory+"-retained", directory))
	_, err = NewLibrary(directory, state).List()
	require(t, err)
}
func TestLibraryPublicationFaultsAndIndependentReplay(t *testing.T) {
	for _, phase := range []string{"file", "directory"} {
		t.Run(phase, func(t *testing.T) {
			directory := t.TempDir()
			library := NewLibrary(directory, nil)
			plan, err := library.Prepare(animationFixture(t))
			require(t, err)
			flushes := 0
			library.write = func(path string, data []byte, _ bool) (bool, error) {
				return storage.AtomicWrite(path, data, storage.Rename, func(f *os.File) error {
					flushes++
					if (phase == "file" && flushes == 1) || (phase == "directory" && flushes == 2) {
						return syscall.ENOSPC
					}
					return f.Sync()
				})
			}
			_, published, err := library.Publish(plan)
			if err == nil || published != (phase == "directory") {
				t.Fatalf("incorrect publication outcome %v %v", published, err)
			}
			_, published, err = NewLibrary(directory, nil).Publish(plan)
			require(t, err)
			if !published {
				t.Fatal("replay lost saved definition")
			}
			path := filepath.Join(directory, "fixture.json")
			before, err := os.Stat(path)
			require(t, err)
			_, _, err = NewLibrary(directory, nil).Publish(plan)
			require(t, err)
			after, err := os.Stat(path)
			require(t, err)
			if before.ModTime() != after.ModTime() {
				t.Fatal("replay rewrote saved bytes")
			}
			if after.Mode().Perm() != 0600 {
				t.Fatal("saved animation is not private")
			}
		})
	}
}
func TestLibraryReplayPreservesNewerEditAndMissingObservedRecord(t *testing.T) {
	directory := t.TempDir()
	library := NewLibrary(directory, nil)
	p, err := library.Prepare(animationFixture(t))
	require(t, err)
	_, _, err = library.Publish(p)
	require(t, err)
	path := filepath.Join(directory, "fixture.json")
	require(t, os.WriteFile(path, []byte("external edit"), 0600))
	if _, _, err = library.Publish(p); err == nil {
		t.Fatal("replay overwrote newer edit")
	}
	data, err := os.ReadFile(path)
	require(t, err)
	if !bytes.Equal(data, []byte("external edit")) {
		t.Fatal("external bytes changed")
	}
	// A previously existing target cannot be silently recreated after it disappears.
	next, err := library.Prepare(animationFixture(t))
	require(t, err)
	require(t, os.Remove(path))
	if _, _, err = library.Publish(next); err == nil {
		t.Fatal("missing observed target was recreated")
	}
}

func TestExplicitReplacementCanRepairAnObservedMissingFile(t *testing.T) {
	directory := t.TempDir()
	library := NewLibrary(directory, nil)
	value := object(animationFixture(t))
	old, err := library.Prepare(value)
	require(t, err)
	_, _, err = library.Publish(old)
	require(t, err)
	require(t, os.Remove(filepath.Join(directory, "fixture.json")))
	if _, _, err = library.Publish(old); err == nil {
		t.Fatal("retained first save recreated an observed missing file")
	}
	replacement := value.Copy().Merge(j.New("description", "Explicit repair"))
	plan, err := library.Prepare(replacement)
	require(t, err)
	_, _, err = library.Publish(plan)
	require(t, err)
	actual, err := library.Get("fixture")
	require(t, err)
	if actual.Get("description") != "Explicit repair" {
		t.Fatal("explicit replacement failed to repair missing record")
	}
}
