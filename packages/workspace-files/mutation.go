package workspacefiles

import (
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"os"
	"syscall"
)

// Core retains this Go-authored snapshot until the mutation's reply arrives.
// It is transport state only; it never becomes another filesystem record.
type fileState = storage.FileSnapshot
type mutationState struct {
	Key         string     `json:"key,omitempty"`
	Root        string     `json:"root"`
	Offset      int64      `json:"offset,omitempty"`
	Source      *fileState `json:"source,omitempty"`
	Destination *fileState `json:"destination,omitempty"`
}

func fileID(info os.FileInfo) string          { return storage.FileID(info) }
func observe(path string) (*fileState, error) { return storage.SnapshotFile(path) }
func snapshot(info os.FileInfo) *fileState    { return storage.SnapshotFileInfo(info) }
func sameState(a, b *fileState) bool {
	return a == nil && b == nil || a != nil && b != nil && a.ID == b.ID && a.Version == b.Version
}
func sameFile(a, b *fileState) bool { return a != nil && b != nil && a.ID == b.ID }
func mutationChanged() error {
	return storage.ErrFilesChanged
}
func (w Workspace) prepareMutation(q Request) (*mutationState, error) {
	root, err := storage.Stat(w.Root)
	if err != nil {
		return nil, err
	}
	before := &mutationState{Root: fileID(root)}
	t, err := w.resolve(q.Path, q.Action == "rename" || q.Action == "delete", true)
	if err != nil {
		return nil, err
	}
	if t.relative == "" {
		switch q.Action {
		case "rename":
			return nil, errors.New("Cannot rename the workspace root")
		case "delete":
			return nil, errors.New("Cannot delete the workspace root")
		}
	}
	switch q.Action {
	case "rename", "delete":
		before.Source, err = observe(t.absolute)
		if err != nil {
			return nil, err
		}
		if before.Source == nil {
			return nil, &os.PathError{Op: "lstat", Path: t.absolute, Err: syscall.ENOENT}
		}
		if q.Action == "rename" {
			dest, e := w.resolve(q.NextPath, false, true)
			if e != nil {
				return nil, e
			}
			if dest.relative == "" {
				return nil, errors.New("Cannot rename the workspace root")
			}
			before.Destination, err = observe(dest.absolute)
			if err != nil {
				return nil, err
			}
			if before.Destination != nil {
				return nil, errors.New("Destination already exists")
			}
		}
	default:
		return nil, fmt.Errorf("Unknown workspace mutation %s", q.Action)
	}
	return before, nil
}
func (w Workspace) mutate(q Request) (any, error) {
	t, err := w.resolve(q.Path, false, true)
	if err != nil {
		return nil, err
	}
	if t.relative == "" {
		switch q.Op {
		case "rename":
			return nil, errors.New("Cannot rename the workspace root")
		case "delete":
			return nil, errors.New("Cannot delete the workspace root")
		}
	}
	if q.Before == nil {
		return nil, errors.New("Workspace mutation requires its prepared file identities")
	}
	if q.Op == "delete" {
		before := &storage.DeletionState{Root: q.Before.Root, Source: q.Before.Source}
		if err := storage.DeletePrepared(w.Root, t.absolute, before, q.Recovering, func(string) error {
			_, err := w.Delete(q.Path) // Recheck the owner's authorization at publication.
			return err
		}); err != nil {
			return nil, err
		}
		return map[string]string{"path": t.relative}, nil
	}
	root, err := storage.Stat(w.Root)
	if err != nil {
		return nil, err
	}
	if fileID(root) != q.Before.Root {
		return nil, mutationChanged()
	}
	current, err := observe(t.absolute)
	if err != nil {
		return nil, err
	}
	switch q.Op {
	case "rename":
		dest, err := w.resolve(q.NextPath, false, true)
		if err != nil {
			return nil, err
		}
		if dest.relative == "" {
			return nil, errors.New("Cannot rename the workspace root")
		}
		target, err := observe(dest.absolute)
		if err != nil {
			return nil, err
		}
		if q.Recovering && sameFile(target, q.Before.Source) {
			return entry(dest.relative, dest.absolute)
		}
		if !sameState(current, q.Before.Source) {
			return nil, mutationChanged()
		}
		if target != nil {
			return nil, errors.New("Destination already exists")
		}
		return w.Rename(q.Path, q.NextPath)
	default:
		return nil, fmt.Errorf("Unknown workspace mutation %s", q.Op)
	}
}
