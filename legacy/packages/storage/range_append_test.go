package storage

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestReadRangeAndAppendRetainBytesAndAliases(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "file")
	alias := filepath.Join(root, "alias")
	linked := filepath.Join(root, "linked")
	if err := os.WriteFile(path, []byte("α🐶"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(path, alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("file", linked); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(path)
	got, err := ReadRange(linked, 1, 2)
	if err != nil || !bytes.Equal(got, []byte("α🐶")[1:3]) {
		t.Fatalf("range %x %v", got, err)
	}
	got, err = ReadRange(path, 0, 1<<40)
	if err != nil || string(got) != "α🐶" {
		t.Fatalf("short file range %q %v", got, err)
	}
	got, err = ReadRange(path, 100, 5)
	if err != nil || len(got) != 0 {
		t.Fatalf("EOF %x %v", got, err)
	}
	if _, err = ReadRange(path, -1, 1); !errors.Is(err, syscall.EINVAL) {
		t.Fatalf("negative range: %v", err)
	}
	if _, err = ReadRange(filepath.Join(root, "missing"), 0, 0); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing: %v", err)
	}
	if _, err = ReadRange(root, 0, 1); !errors.Is(err, syscall.EISDIR) {
		t.Fatalf("directory: %v", err)
	}
	if _, err = AppendContents(linked, []byte("+"), 0666); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(path)
	if !os.SameFile(before, after) || after.Mode().Perm() != 0600 {
		t.Fatal("append replaced inode or permissions")
	}
	got, err = os.ReadFile(alias)
	if err != nil || string(got) != "α🐶+" {
		t.Fatalf("hard link %q %v", got, err)
	}
	if _, err = AppendContents(filepath.Join(root, "new"), nil, 0666); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(root, "new")); err != nil || info.Size() != 0 {
		t.Fatalf("empty append %v %v", info, err)
	}
}
func TestRangeAndAppendNeverWaitForAPipePeer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pipe")
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRange(path, 0, 100); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("pipe read: %v", err)
	}
	if _, err := AppendContents(path, []byte("x"), 0600); err == nil {
		t.Fatal("pipe append was accepted")
	}
}
