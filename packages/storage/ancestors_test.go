package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDirectoryPreparationRetriesBeforePublishing(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "new", "nested")
	failure := errors.New("ancestor flush interrupted")
	flush := func(f *os.File) error {
		if f.Name() == root {
			return failure
		}
		return f.Sync()
	}
	path := filepath.Join(dir, "record")
	if published, err := AtomicWrite(path, []byte("kept"), os.Rename, flush); published || !errors.Is(err, failure) {
		t.Fatal(published, err)
	}
	if _, err := os.Stat(filepath.Join(root, "new")); !os.IsNotExist(err) {
		t.Fatal("incomplete empty creation was not rolled back", err)
	}
	seen := map[string]bool{}
	sync := func(f *os.File) error { seen[f.Name()] = true; return f.Sync() }
	published, err := AtomicWrite(path, []byte("kept"), func(from, to string) error {
		for _, required := range []string{root, filepath.Join(root, "new"), dir} {
			if !seen[required] {
				t.Errorf("unconfirmed directory before publication: %s", required)
			}
		}
		return os.Rename(from, to)
	}, sync)
	if !published || err != nil {
		t.Fatal(published, err)
	}
	for parent := filepath.Dir(root); ; parent = filepath.Dir(parent) {
		if seen[parent] {
			t.Fatal("flushed outside the established boundary", parent)
		}
		if filepath.Dir(parent) == parent {
			break
		}
	}
	if published, err = AtomicWrite(filepath.Join(root, "existing-parent-record"), []byte("kept"), os.Rename, flush); !published || !errors.Is(err, failure) {
		t.Fatal("lost post-publication final flush boundary", published, err)
	}
	if err = ConfirmPublication(path); err != nil {
		t.Fatal(err)
	}
}
func TestExistingStoreBelowExecuteOnlyAncestor(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires unprivileged permission checks")
	}
	parent := filepath.Join(t.TempDir(), "traversable")
	dir := filepath.Join(parent, "store")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(parent, 0111); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(parent, 0700) })
	for _, path := range []string{filepath.Join(dir, "record"), filepath.Join(dir, "new", "nested", "record")} {
		if published, err := WriteFile(path, []byte("kept"), false); !published || err != nil {
			t.Fatal(published, err)
		}
		if err := ConfirmPublication(path); err != nil {
			t.Fatal(err)
		}
	}
	if published, err := PublishDirectory(filepath.Join(dir, "revision"), map[string][]byte{"nested/body.md": []byte("kept")}); !published || err != nil {
		t.Fatal(published, err)
	}
}
