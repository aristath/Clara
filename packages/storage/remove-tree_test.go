package storage

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestRemoveTreeEmptyNeverRemovesOrFlushes(t *testing.T) {
	if err := removeTree("", func(string) error { t.Fatal("empty path reached removal"); return nil }, func(*os.File) error { t.Fatal("empty path reached flush"); return nil }); err != nil {
		t.Fatal(err)
	}
}

func TestRemoveTreePreservesRawParentMeaning(t *testing.T) {
	root := t.TempDir()
	for _, path := range []string{"actual/deep", "actual/victim", "victim"} {
		if err := os.MkdirAll(filepath.Join(root, path), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(root, "actual/deep"), filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if err := RemoveTree(root + "/link/../victim"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "actual/victim")); !os.IsNotExist(err) {
		t.Fatal("linked parent's target was not removed", err)
	}
	if _, err := os.Stat(filepath.Join(root, "victim")); err != nil {
		t.Fatal("lexical target was removed instead", err)
	}
}

func TestRemoveTreeTrailingSlashRequiresDirectoryAndRetainsLinkTarget(t *testing.T) {
	root := t.TempDir()
	directory, file, link := filepath.Join(root, "directory"), filepath.Join(root, "file"), filepath.Join(root, "link")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := RemoveTree(file + "/"); !errors.Is(err, syscall.ENOTDIR) {
		t.Fatal("trailing slash selected a regular file", err)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "keep" {
		t.Fatal("regular file was lost", err)
	}
	if err := os.Symlink(directory, link); err != nil {
		t.Fatal(err)
	}
	if err := RemoveTree(link + "/"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(directory); err != nil {
		t.Fatal("link target was removed", err)
	}
	if err := RemoveTree(directory + "/"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("directory was not removed", err)
	}
}

func TestRemoveTreeConfirmsInterruptedRemoval(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "skill")
	if err := os.Mkdir(path, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "SKILL.md"), []byte("record"), 0600); err != nil {
		t.Fatal(err)
	}
	failure := errors.New("flush interrupted")
	if err := removeTree(path, os.RemoveAll, func(*os.File) error { return failure }); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("removal did not happen", err)
	}
	confirmed := false
	if err := removeTree(path, os.RemoveAll, func(file *os.File) error { confirmed = file.Name() == root; return file.Sync() }); err != nil || !confirmed {
		t.Fatal("lost removal was not confirmed", err)
	}
}

func TestRemoveTreePreservesLinkTargetAndReportsFailure(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.Mkdir(target, 0755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := RemoveTree(link); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatal("followed root symlink", err)
	}
	failure := errors.New("removal unavailable")
	if err := removeTree(target, func(string) error { return failure }, (*os.File).Sync); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatal("failed removal removed data", err)
	}
	if err := RemoveTree(filepath.Join(root, "missing", "child")); err != nil {
		t.Fatal(err)
	}
}
