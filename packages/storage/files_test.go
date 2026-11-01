package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestAtomicPublicationAndRecoveryBoundary(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "nested", "record.json")
	if published, err := AtomicWrite(path, []byte("kept"), os.Rename, (*os.File).Sync); err != nil || !published {
		t.Fatalf("publish: %v %v", published, err)
	}
	sync := func(f *os.File) error {
		info, err := f.Stat()
		if err != nil {
			return err
		}
		if info.IsDir() {
			return errors.New("directory unavailable")
		}
		return f.Sync()
	}
	if published, err := AtomicWrite(path, []byte("new"), os.Rename, sync); err == nil || !published {
		t.Fatalf("post-publication failure lost state: %v %v", published, err)
	}
	value, err := os.ReadFile(path)
	if err != nil || string(value) != "new" {
		t.Fatal(string(value), err)
	}
	files, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(files) != 1 {
		t.Fatal(files, err)
	}
	if published, err := AtomicWrite(path, []byte("overwrite"), os.Link, (*os.File).Sync); err == nil || published {
		t.Fatal("exclusive publication replaced an existing record")
	}
}
func TestTemporaryNamesFollowActualPublicationWriters(t *testing.T) {
	root := t.TempDir()
	interrupted := errors.New("before publication")
	capture := func(from, to string) error {
		if !IsTemporaryName(filepath.Base(from)) {
			t.Errorf("writer artifact is not recognized: %s", from)
		}
		if IsTemporaryName(filepath.Base(to)) {
			t.Errorf("accepted record treated as temporary: %s", to)
		}
		return interrupted
	}
	if published, err := AtomicWrite(filepath.Join(root, "record.json"), []byte("staged"), capture, (*os.File).Sync); published || !errors.Is(err, interrupted) {
		t.Fatal(published, err)
	}
	if published, err := publishDirectory(filepath.Join(root, "revision"), map[string][]byte{"module.md": []byte("staged")}, capture, (*os.File).Sync); published || !errors.Is(err, interrupted) {
		t.Fatal(published, err)
	}
	for _, name := range []string{"record.md", "record.json", "notes.tmp", ".unrelated.tmp", ".write-.tmp", ".publish-.tmp", "nested/.write-token.tmp", "../.write-token.tmp", ".write-token.md"} {
		if IsTemporaryName(name) {
			t.Errorf("unrelated entry hidden as a storage artifact: %q", name)
		}
	}
}
