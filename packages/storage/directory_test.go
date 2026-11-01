package storage

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

func TestDirectoryPublicationIsExclusiveAndComplete(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "revision")
	var writers sync.WaitGroup
	var winners atomic.Int32
	for range 8 {
		writers.Go(func() {
			files := map[string][]byte{"one.md": []byte("one"), "nested/two.md": []byte("two")}
			published, err := PublishDirectory(path, files)
			if err == nil && published {
				winners.Add(1)
			} else if !os.IsExist(err) {
				t.Errorf("unexpected publication: %v %v", published, err)
			}
		})
	}
	writers.Wait()
	if winners.Load() != 1 {
		t.Fatalf("%d winners", winners.Load())
	}
	for name, want := range map[string]string{"one.md": "one", "nested/two.md": "two"} {
		data, err := ReadRegularFile(filepath.Join(path, name))
		if err != nil || string(data) != want {
			t.Fatalf("incomplete publication %s: %q %v", name, data, err)
		}
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 {
		t.Fatalf("staging remains: %v %v", entries, err)
	}
	empty := filepath.Join(root, "occupied")
	if err := os.Mkdir(empty, 0700); err != nil {
		t.Fatal(err)
	}
	if published, err := PublishDirectory(empty, map[string][]byte{"new": []byte("new")}); published || !os.IsExist(err) {
		t.Fatalf("replaced an existing empty directory: %v %v", published, err)
	}
	entries, err = os.ReadDir(empty)
	if err != nil || len(entries) != 0 {
		t.Fatalf("changed occupied destination: %v %v", entries, err)
	}
}
func TestDirectoryPublicationReportsItsDurabilityBoundary(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "revision")
	flushError := errors.New("parent unavailable")
	flush := func(f *os.File) error {
		if f.Name() == root {
			return flushError
		}
		return f.Sync()
	}
	published, err := publishDirectory(path, map[string][]byte{"a.md": []byte("kept")}, os.Rename, flush)
	if !published || !errors.Is(err, flushError) {
		t.Fatalf("lost publication status: %v %v", published, err)
	}
	data, err := ReadRegularFile(filepath.Join(path, "a.md"))
	if err != nil || string(data) != "kept" {
		t.Fatalf("lost published files: %q %v", data, err)
	}
	if err := ConfirmPublication(path); err != nil {
		t.Fatal(err)
	}
	failed := filepath.Join(root, "failed")
	if published, err := publishDirectory(failed, map[string][]byte{"a.md": []byte("pending")}, func(string, string) error { return flushError }, (*os.File).Sync); published || !errors.Is(err, flushError) {
		t.Fatalf("pre-publication outcome: %v %v", published, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 {
		t.Fatalf("failed staging remains: %v %v", entries, err)
	}
	if published, err := PublishDirectory(filepath.Join(root, "rejected"), map[string][]byte{"../outside": []byte("outside")}); published || err == nil {
		t.Fatal("accepted an escaping path")
	}
}

func TestDirectoryStagingFailureDoesNotPublish(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "revision")
	failure := errors.New("staged file flush unavailable")
	flush := func(file *os.File) error {
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			return failure
		}
		return file.Sync()
	}
	published, err := publishDirectory(path, map[string][]byte{"nested/file.md": []byte("pending")}, os.Rename, flush)
	if published || !errors.Is(err, failure) {
		t.Fatalf("published an incompletely flushed tree: %v, %v", published, err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("failed staging left files behind: %v, %v", entries, err)
	}
}
func TestSharedReadsAndCanonicalPaths(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "file")
	if _, err := WriteFile(path, []byte("original"), true); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteFile(path, []byte("overwrite"), true); !os.IsExist(err) {
		t.Fatal("exclusive file overwritten:", err)
	}
	link := filepath.Join(root, "alias")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRegularFile(link); err == nil {
		t.Fatal("followed a runtime file link")
	}
	if _, err := ReadRegularFile(root); !errors.Is(err, ErrNotRegular) {
		t.Fatal("read a directory:", err)
	}
	if got, err := ResolvePath(link); err != nil || got != path {
		t.Fatal(got, err)
	}
	missing := filepath.Join(root, "missing", "child")
	if got, err := CanonicalWritePath(missing); err != nil || got != missing {
		t.Fatal(got, err)
	}
	if _, err := ResolvePath(missing); !os.IsNotExist(err) {
		t.Fatal("missing parent was resolved:", err)
	}
	dangling := filepath.Join(root, "dangling")
	if err := os.Symlink(missing, dangling); err != nil {
		t.Fatal(err)
	}
	if _, err := CanonicalWritePath(dangling); err == nil {
		t.Fatal("accepted a dangling link")
	}
}
