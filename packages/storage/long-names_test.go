package storage

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func filesystemNameLimit(t *testing.T, directory string) int {
	t.Helper()
	var info unix.Statfs_t
	if err := unix.Statfs(directory, &info); err != nil {
		t.Fatal(err)
	}
	return int(info.Namelen)
}

func TestPublicationPreservesFilesystemNameRange(t *testing.T) {
	for name, write := range map[string]func(string, []byte) (bool, error){
		"private":    func(path string, data []byte) (bool, error) { return WriteFile(path, data, false) },
		"authorized": func(path string, data []byte) (bool, error) { return ReplaceFile(path, data, 0600) },
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			path := filepath.Join(root, strings.Repeat("a", filesystemNameLimit(t, root)))
			// Prove the destination is legal independently of our publication helper.
			if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
				t.Fatal(err)
			}
			if published, err := write(path, []byte("updated")); !published || err != nil {
				t.Fatal(published, err)
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != "updated" {
				t.Fatal(string(data), err)
			}
			if published, err := WriteFile(path, []byte("overwrite"), true); published || !errors.Is(err, os.ErrExist) {
				t.Fatal(published, err)
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != "updated" {
				t.Fatal(string(data), err)
			}
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 1 {
				t.Fatal("temporary files remain", entries, err)
			}
		})
	}
	root := t.TempDir()
	name := strings.Repeat("d", filesystemNameLimit(t, root))
	path := filepath.Join(root, name)
	if published, err := PublishDirectory(path, map[string][]byte{name: []byte("complete")}); !published || err != nil {
		t.Fatal(published, err)
	}
	if data, err := os.ReadFile(filepath.Join(path, name)); err != nil || string(data) != "complete" {
		t.Fatal(string(data), err)
	}
	if published, err := PublishDirectory(path, map[string][]byte{"other": []byte("overwrite")}); published || !os.IsExist(err) {
		t.Fatal(published, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 {
		t.Fatal("staging remains", entries, err)
	}
}

func TestUnwriteableDestinationDoesNotLeaveTemporaryFiles(t *testing.T) {
	root := t.TempDir()
	name := strings.Repeat("x", filesystemNameLimit(t, root)+1)
	if published, err := ReplaceFile(filepath.Join(root, name), []byte("pending"), 0600); published || !errors.Is(err, unix.ENAMETOOLONG) {
		t.Fatal(published, err)
	}
	if published, err := PublishDirectory(filepath.Join(root, name), map[string][]byte{"file": []byte("pending")}); published || !errors.Is(err, unix.ENAMETOOLONG) {
		t.Fatal(published, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("failed publication left artifacts", entries, err)
	}
}
