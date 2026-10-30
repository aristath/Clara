package playbooks

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestFailedWriterReleaseCanBeRetried(t *testing.T) {
	root := t.TempDir()
	engine := NewEngine()
	defer engine.Close()
	request := func(op string) *Object { return engine.Execute(j.New("directory", root, "handle", "test", "op", op)) }
	if reply := request("ensure"); reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	path := filepath.Join(root, "writer.json")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "blocked"), []byte("retain owner"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := request("close"); !reply.Has("error") {
		t.Fatal("expected failed release")
	}
	if engine.owners["test"] == nil {
		t.Fatal("forgot the writer after failed release")
	}
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if reply := request("close"); reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	if engine.owners["test"] != nil {
		t.Fatal("writer not released after recovery")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("ownership file retained: %v", err)
	}
}
