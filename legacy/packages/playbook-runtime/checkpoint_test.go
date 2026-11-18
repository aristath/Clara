package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"testing"
)

func TestCheckpointPublicationKeepsBytesAndAuthorizedParentLinks(t *testing.T) {
	root := t.TempDir()
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(alias, "nested", "state.json")
	text := "{\"call:0:run\":\"started\",\"unicode\":\"α🐶\"}\n"
	engine := NewEngine()
	defer engine.Close()
	reply := engine.Execute(j.New("domain", "run-state", "op", "write", "path", path, "text", text))
	if reply.Has("error") {
		t.Fatalf("Publication failed: %s", j.Encode(reply))
	}
	data, err := os.ReadFile(filepath.Join(root, "nested", "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != text {
		t.Fatalf("Checkpoint bytes changed: %q", data)
	}
	// Repeating the same publication after a lost acknowledgement has no effects
	// beyond confirming the same existing checkpoint.
	reply = engine.Execute(j.New("domain", "run-state", "op", "write", "path", path, "text", text))
	if reply.Has("error") {
		t.Fatal(j.String(reply))
	}
}
