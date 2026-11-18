package storage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCreateFileExclusive(t *testing.T) {
	root := t.TempDir()
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(alias, "record")
	published, err := CreateFile(path, []byte("first"), 0600)
	if err != nil || !published {
		t.Fatalf("create: %v %v", published, err)
	}
	published, err = CreateFile(path, []byte("second"), 0600)
	if !os.IsExist(err) || published {
		t.Fatalf("existing: %v %v", published, err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "first" {
		t.Fatalf("contents: %q %v", data, err)
	}
	dangling := filepath.Join(alias, "dangling")
	if err := os.Symlink("missing", dangling); err != nil {
		t.Fatal(err)
	}
	if published, err := CreateFile(dangling, []byte("bad"), 0600); published || !os.IsExist(err) {
		t.Fatalf("symlink: %v %v", published, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 2 {
		t.Fatalf("temporary files: %v %v", entries, err)
	}
}
