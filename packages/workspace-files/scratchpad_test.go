package workspacefiles

import (
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestScratchpadRequestsIsolateDamageAndPreserveFiles(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "file")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	for _, q := range []Request{
		{Op: "write", Root: root, Path: "file", Content: "erase"},
		{Op: "read", Path: "file"},
		{Op: "read", Root: root, Path: "../escape"},
	} {
		if reply := owner.ScratchpadStep(q, false); reply.Get("error") == nil {
			t.Fatalf("invalid operation accepted: %v", reply)
		}
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "keep" {
		t.Fatalf("content changed: %q %v", data, err)
	}
	if err := os.WriteFile(filepath.Join(root, "bad.json"), []byte("{bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := owner.ScratchpadStep(Request{Op: "read-json", Root: root, Path: "bad.json"}, false); reply.Get("syntax") != "{bad" {
		t.Fatal("syntax diagnostic lost", reply)
	}
	if reply := owner.ScratchpadStep(Request{Op: "read", Root: root, Path: "file"}, false); reply.Get("error") != nil {
		t.Fatal("healthy request failed", reply)
	}
}
func TestScratchpadParallelReadsRetainCallerInput(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "file"), []byte("α🐶"), 0600); err != nil {
		t.Fatal(err)
	}
	request := Request{Op: "read", Root: root, Path: "file", MaxBytes: float64(3)}
	before := request
	owner := &Owner{}
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			for range 10 {
				reply := owner.ScratchpadStep(request, false)
				result, _ := reply.Get("result").(*j.Object)
				if reply.Get("error") != nil || result == nil || result.Get("content") != "α�" {
					t.Errorf("failed read: %v", reply)
				}
			}
		})
	}
	group.Wait()
	if !reflect.DeepEqual(request, before) {
		t.Fatal("caller request was mutated")
	}
}
