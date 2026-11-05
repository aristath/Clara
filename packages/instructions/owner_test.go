package instructions

import (
	"os"
	"path/filepath"
	"testing"
)

func TestApplicationOwnerPublishesAndResetsAnOverlayWithCacheInvalidation(t *testing.T) {
	root := t.TempDir()
	core := filepath.Join(root, "data")
	path := filepath.Join(core, "skills/example/SKILL.md")
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("---\nname: Example\n---\ncore"), 0640); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	q := Request{CoreRoot: core, OverlayRoot: filepath.Join(root, "overlay"), Op: "list-skills"}
	if reply := owner.Call(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	q.Op, q.ID, q.Input = "save-skill", "example", map[string]any{"name": "Example", "description": "", "content": "overlay"}
	if reply := owner.Call(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	q.Op = "list-skills"
	if reply := owner.Call(q); reply.Error != "" || reply.Result.([]map[string]any)[0]["source"] != "overlay" {
		t.Fatalf("stale discovery after save: %+v", reply)
	}
	q.Op = "reset-skill"
	if reply := owner.Call(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	q.Op = "list-skills"
	if reply := owner.Call(q); reply.Error != "" || reply.Result.([]map[string]any)[0]["source"] != "core" {
		t.Fatalf("stale discovery after reset: %+v", reply)
	}
}

func TestRetainedSkillWritesWaitForOriginalRootsBeforeAndAfterPublication(t *testing.T) {
	for _, directory := range []string{"data", "overlay"} {
		for _, published := range []bool{false, true} {
			root := t.TempDir()
			core, overlay := filepath.Join(root, "data"), filepath.Join(root, "overlay")
			for _, path := range []string{core, overlay} {
				if err := os.Mkdir(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			q := Request{CoreRoot: core, OverlayRoot: overlay, Op: "prepare-write"}
			prepared := Run(q)
			if prepared.Error != "" {
				t.Fatal(prepared.Error)
			}
			q.Storage = prepared.Result.([]storageRoot)
			q.Op, q.ID, q.Input = "save-skill", "retained", map[string]any{"name": "Retained", "description": "", "content": "saved body"}
			if published {
				if reply := Run(q); reply.Error != "" {
					t.Fatal(reply.Error)
				}
			}
			path := filepath.Join(root, directory)
			held := path + "-held"
			if err := os.Rename(path, held); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
			if reply := Run(q); reply.Error == "" || !reply.Retryable {
				t.Fatalf("replacement accepted for %s (published=%v): %+v", directory, published, reply)
			}
			if entries, err := os.ReadDir(path); err != nil || len(entries) != 0 {
				t.Fatal("retained write changed replacement storage", entries, err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(held, path); err != nil {
				t.Fatal(err)
			}
			if reply := Run(q); reply.Error != "" || reply.Result.(map[string]any)["content"] != "\nsaved body\n" {
				t.Fatalf("repair did not complete retained write: %+v", reply)
			}
		}
	}
}
