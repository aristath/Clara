package storage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestContentsRetainIdentityPermissionsAndLinks(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.WriteFile(target, []byte("old longer contents"), 0640); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(target)
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
	if published, err := WriteContents(alias, []byte("new"), 0600); err != nil || !published {
		t.Fatalf("%v %v", published, err)
	}
	after, _ := os.Stat(target)
	if !os.SameFile(before, after) || after.Mode().Perm() != 0640 {
		t.Fatalf("identity/permissions changed: %v", after)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "new" {
		t.Fatalf("%q %v", data, err)
	}
	if info, err := os.Lstat(alias); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("link replaced: %v %v", info, err)
	}
	if err := ConfirmFileWrite(alias); err != nil {
		t.Fatal(err)
	}
}

func TestContentsCreateThroughDanglingLinkAndReportUnpublishedFailures(t *testing.T) {
	root := t.TempDir()
	target, alias := filepath.Join(root, "target"), filepath.Join(root, "alias")
	if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
	if published, err := WriteContents(alias, []byte("created"), 0600); err != nil || !published {
		t.Fatalf("%v %v", published, err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "created" {
		t.Fatalf("%q %v", data, err)
	}
	if published, err := WriteContents(root, []byte("bad"), 0600); err == nil || published {
		t.Fatalf("%v %v", published, err)
	}
	if err := ConfirmFileWrite(filepath.Join(root, "missing")); !os.IsNotExist(err) {
		t.Fatalf("%v", err)
	}
}
