package workspacefiles

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestScratchpadFramesIsolateDamageAndPreserveFiles(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "file")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	call := func(id string, request map[string]any) map[string]any {
		t.Helper()
		input, _ := json.Marshal(map[string]any{"id": id, "request": request})
		data := Handle(input)
		var response map[string]any
		if err := json.Unmarshal(data, &response); err != nil {
			t.Fatalf("invalid frame %q: %v", data, err)
		}
		if response["id"] != id {
			t.Fatal("request identity lost")
		}
		return response["reply"].(map[string]any)
	}
	for _, q := range []map[string]any{
		{"domain": "scratchpad", "op": "write", "root": root, "path": "file"},
		{"domain": "scratchpad", "op": "write", "root": root, "path": "file", "content": "erase"},
		{"domain": "scratchpad", "op": "read", "path": "file"},
		{"domain": "scratchpad", "op": "read", "root": root, "path": "../escape"},
	} {
		if reply := call("damaged", q); reply["error"] == nil {
			t.Fatalf("invalid operation accepted: %v", reply)
		}
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "keep" {
		t.Fatalf("content changed: %q %v", got, err)
	}
	if err := os.WriteFile(filepath.Join(root, "bad.json"), []byte("{bad"), 0600); err != nil {
		t.Fatal(err)
	}
	failed := call("syntax", map[string]any{"domain": "scratchpad", "op": "read-json", "root": root, "path": "bad.json"})
	if failed["value"].(map[string]any)["syntax"] != "{bad" {
		t.Fatal("syntax diagnostic lost")
	}
	good := call("healthy", map[string]any{"domain": "scratchpad", "op": "read", "root": root, "path": "file"})
	result := good["value"].(map[string]any)["result"].(map[string]any)
	if result["content"] != "keep" {
		t.Fatalf("healthy request failed: %v", good)
	}
}
func TestScratchpadParallelReadsKeepCallerFramesImmutable(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "file"), []byte("α🐶"), 0600); err != nil {
		t.Fatal(err)
	}
	input, _ := json.Marshal(map[string]any{"id": "read", "request": map[string]any{"domain": "scratchpad", "op": "read", "root": root, "path": "file", "maxBytes": 3}})
	before := append([]byte{}, input...)
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			for range 10 {
				reply := Handle(input)
				if !json.Valid(reply) || bytes.Contains(reply, []byte(`"error"`)) {
					t.Errorf("failed reply %q", reply)
				}
			}
		})
	}
	group.Wait()
	if !bytes.Equal(input, before) {
		t.Fatal("input frame was mutated")
	}
}
