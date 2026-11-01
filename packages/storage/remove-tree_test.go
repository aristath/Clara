package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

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
