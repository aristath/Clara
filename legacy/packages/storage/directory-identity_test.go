package storage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestDirectoryIdentitySurvivesTransportAndRefusesReplacements(t *testing.T) {
	path := filepath.Join(t.TempDir(), "store")
	if err := MkdirAllDurable(path, 0700, (*os.File).Sync); err != nil {
		t.Fatal(err)
	}
	original, err := SnapshotDirectory(path)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(original)
	if err != nil {
		t.Fatal(err)
	}
	var retained DirectoryIdentity
	if err = json.Unmarshal(data, &retained); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(path, "record"), []byte("ordinary edits"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = retained.Check(); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(path, path+"-original"); err != nil {
		t.Fatal(err)
	}
	if err = retained.Check(); !os.IsNotExist(err) {
		t.Fatal("missing original was accepted", err)
	}
	if err = os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err = retained.Check(); err == nil {
		t.Fatal("replacement accepted")
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(path+"-original", path); err != nil {
		t.Fatal(err)
	}
	if err = retained.Check(); err == nil {
		t.Fatal("symlink replacement accepted")
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(path+"-original", path); err != nil {
		t.Fatal(err)
	}
	if err = retained.Check(); err != nil {
		t.Fatal("original not recoverable", err)
	}
}
