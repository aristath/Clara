package workspacefiles

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func planned(t *testing.T, w Workspace, q Request) Request {
	t.Helper()
	q.Action = q.Op
	var err error
	q.Before, err = w.prepareMutation(q)
	if err != nil {
		t.Fatal(err)
	}
	// A fresh native worker receives only the serialized Core-held snapshot.
	data, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	var restored Request
	if err = json.Unmarshal(data, &restored); err != nil {
		t.Fatal(err)
	}
	return restored
}
func TestRenameRecoveryLeavesRecreatedSourceAlone(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	put(t, root, "old.txt", "original")
	q := planned(t, w, Request{Op: "rename", Path: "old.txt", NextPath: "new.txt"})
	if _, err := w.mutate(q); err != nil {
		t.Fatal(err)
	}
	put(t, root, "old.txt", "replacement")
	q.Recovering = true
	for range 2 {
		if _, err := w.mutate(q); err != nil {
			t.Fatal(err)
		}
	}
	for path, want := range map[string]string{"old.txt": "replacement", "new.txt": "original"} {
		got, err := os.ReadFile(filepath.Join(root, path))
		if err != nil || string(got) != want {
			t.Fatalf("%s: %q %v", path, got, err)
		}
	}
}
func TestDeleteRecoveryLeavesReplacementAlone(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	put(t, root, "old.txt", "original")
	q := planned(t, w, Request{Op: "delete", Path: "old.txt"})
	if _, err := w.mutate(q); err != nil {
		t.Fatal(err)
	}
	put(t, root, "old.txt", "replacement")
	q.Recovering = true
	if _, err := w.mutate(q); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, "old.txt"))
	if err != nil || string(got) != "replacement" {
		t.Fatalf("replacement changed: %q %v", got, err)
	}
}
func TestInterruptedBeforeMutationResumesUnchangedWork(t *testing.T) {
	for _, op := range []string{"rename", "delete"} {
		t.Run(op, func(t *testing.T) {
			root := t.TempDir()
			w := Workspace{root, "user-1"}
			put(t, root, "old.txt", "original")
			q := planned(t, w, Request{Op: op, Path: "old.txt", NextPath: "new.txt"})
			q.Recovering = true
			if _, err := w.mutate(q); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Join(root, "old.txt")); !os.IsNotExist(err) {
				t.Fatal("original path still exists:", err)
			}
			if op == "rename" {
				got, err := os.ReadFile(filepath.Join(root, "new.txt"))
				if err != nil || string(got) != "original" {
					t.Fatalf("rename failed: %q %v", got, err)
				}
			}
		})
	}
}
func TestRecoveryDoesNotMutateEditedOriginal(t *testing.T) {
	for _, op := range []string{"rename", "delete"} {
		t.Run(op, func(t *testing.T) {
			root := t.TempDir()
			w := Workspace{root, "user-1"}
			put(t, root, "old.txt", "original")
			q := planned(t, w, Request{Op: op, Path: "old.txt", NextPath: "new.txt"})
			put(t, root, "old.txt", "newer edited content")
			q.Recovering = true
			if _, err := w.mutate(q); err == nil || !strings.Contains(err.Error(), "preserved") {
				t.Fatal("expected a preserved-file conflict:", err)
			}
			got, err := os.ReadFile(filepath.Join(root, "old.txt"))
			if err != nil || string(got) != "newer edited content" {
				t.Fatalf("newer content changed: %q %v", got, err)
			}
		})
	}
}
func TestPublicationRecoveryAndNewerReplacement(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	stage := put(t, root, "stage.part", "published")
	put(t, root, "target.txt", "before")
	q := planned(t, w, Request{Op: "publish", Path: "target.txt", StagedPath: stage, Overwrite: true})
	if _, err := w.mutate(q); err != nil {
		t.Fatal(err)
	}
	q.Recovering = true
	if _, err := w.mutate(q); err != nil {
		t.Fatal("lost publication reply:", err)
	}
	// An edit of the published inode must be acknowledged without rewriting it.
	put(t, root, "target.txt", "edited after publication")
	if _, err := w.mutate(q); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "target.txt")); err != nil {
		t.Fatal(err)
	}
	put(t, root, "target.txt", "replacement")
	if _, err := w.mutate(q); err == nil || !strings.Contains(err.Error(), "preserved") {
		t.Fatal("overwrote newer replacement:", err)
	}
	got, err := os.ReadFile(filepath.Join(root, "target.txt"))
	if err != nil || string(got) != "replacement" {
		t.Fatalf("replacement changed: %q %v", got, err)
	}
}
func TestChangedStagingIsNotPublished(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	stage := put(t, root, "stage.part", "verified bytes")
	q := planned(t, w, Request{Op: "publish", Path: "target.txt", StagedPath: stage, Overwrite: true})
	put(t, root, "stage.part", "different bytes")
	q.Recovering = true
	if _, err := w.mutate(q); err == nil || !strings.Contains(err.Error(), "preserved") {
		t.Fatal("published changed staging:", err)
	}
	if _, err := os.Stat(filepath.Join(root, "target.txt")); !os.IsNotExist(err) {
		t.Fatal("created a destination:", err)
	}
}
func TestUnobservableStorageIsNotACompletedDeletion(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "workspace")
	if err := os.Mkdir(directory, 0755); err != nil {
		t.Fatal(err)
	}
	w := Workspace{directory, "user-1"}
	put(t, directory, "file.txt", "original")
	q := planned(t, w, Request{Op: "delete", Path: "file.txt"})
	q.Recovering = true
	moved := filepath.Join(root, "unavailable")
	if err := os.Rename(directory, moved); err != nil {
		t.Fatal(err)
	}
	if _, err := w.mutate(q); err == nil {
		t.Fatal("unavailable root treated as a completed deletion")
	}
	if err := os.Mkdir(directory, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := w.mutate(q); err == nil {
		t.Fatal("an empty replacement root was mistaken for the original storage")
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(moved, directory); err != nil {
		t.Fatal(err)
	}
	if _, err := w.mutate(q); err != nil {
		t.Fatal("repaired root did not recover:", err)
	}
}
