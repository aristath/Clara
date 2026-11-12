package storage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestScopedUnlinkRemovesLinksWithoutFollowingThemOrRemovingDirectories(t *testing.T) {
	directory, outside := t.TempDir(), t.TempDir()
	target := filepath.Join(outside, "saved")
	if err := os.WriteFile(target, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(directory, "label")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(directory, "folder"), 0700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := UnlinkInRoot(root, "label"); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "preserve" {
		t.Fatal("unlink followed the link", err)
	}
	if err := UnlinkInRoot(root, "folder"); err == nil {
		t.Fatal("unlink removed a directory")
	}
	if err := UnlinkInRoot(root, "../saved"); err == nil {
		t.Fatal("unlink escaped its root")
	}
	if _, err := os.Stat(filepath.Join(directory, "folder")); err != nil {
		t.Fatal("directory lost", err)
	}
}
