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
type fileState struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Payload string `json:"payload"`
}
type mutationState struct {
	Key         string     `json:"key,omitempty"`
	Root        string     `json:"root"`
	Offset      int64      `json:"offset,omitempty"`
	Source      *fileState `json:"source,omitempty"`
	Destination *fileState `json:"destination,omitempty"`
}

func fileID(info os.FileInfo) string {
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d", stat.Dev, stat.Ino)
}

func observe(path string) (*fileState, error) {
	info, err := storage.Lstat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return snapshot(info), nil
}
func snapshot(info os.FileInfo) *fileState {
	stat := info.Sys().(*syscall.Stat_t)
	payload := fmt.Sprintf("%d:%d:%d:%d", info.Size(), info.Mode(), info.ModTime().Unix(), info.ModTime().Nanosecond())
	return &fileState{
		ID:      fileID(info),
		Payload: payload,
		Version: fmt.Sprintf("%s:%d:%d", payload, stat.Ctim.Sec, stat.Ctim.Nsec),
	}
}
func sameState(a, b *fileState) bool {
	return a == nil && b == nil || a != nil && b != nil && a.ID == b.ID && a.Version == b.Version
}
func sameFile(a, b *fileState) bool { return a != nil && b != nil && a.ID == b.ID }
func mutationChanged() error {
	return errors.New("Files changed while the operation was pending; current files were preserved. Refresh before retrying.")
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
	case "delete":
		if q.Recovering && (current == nil || !sameFile(current, q.Before.Source)) {
			return map[string]string{"path": t.relative}, nil
		}
		if !sameState(current, q.Before.Source) {
			return nil, mutationChanged()
		}
		return w.Delete(q.Path)
	default:
		return nil, fmt.Errorf("Unknown workspace mutation %s", q.Op)
	}
}
