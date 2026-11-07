package storage

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// FileSnapshot is the existing native before-image transported by filesystem
// owners. IDs stay textual so JSON retains every device/inode bit.
type FileSnapshot struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Payload string `json:"payload"`
}

func FileID(info os.FileInfo) string {
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d", stat.Dev, stat.Ino)
}
func SnapshotFileInfo(info os.FileInfo) *FileSnapshot {
	stat := info.Sys().(*syscall.Stat_t)
	payload := fmt.Sprintf("%d:%d:%d:%d", info.Size(), info.Mode(), info.ModTime().Unix(), info.ModTime().Nanosecond())
	return &FileSnapshot{ID: FileID(info), Payload: payload, Version: fmt.Sprintf("%s:%d:%d", payload, stat.Ctim.Sec, stat.Ctim.Nsec)}
}
func SnapshotFile(path string) (*FileSnapshot, error) {
	info, err := Lstat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return SnapshotFileInfo(info), nil
}

var ErrFilesChanged = errors.New("Files changed while the operation was pending; current files were preserved. Refresh before retrying.")

type DeletionState struct {
	Root   string        `json:"root"`
	Source *FileSnapshot `json:"source"`
}

func deletionPath(root, path string) (string, error) {
	if !filepath.IsAbs(path) {
		path = filepath.Join(root, path)
	}
	relative, err := filepath.Rel(root, path)
	if err != nil || relative == "." || !filepath.IsLocal(relative) {
		return "", errors.New("Deletion must stay inside its original directory")
	}
	return path, nil
}
func PrepareDeletion(root, path string) (*DeletionState, error) {
	target, err := deletionPath(root, path)
	if err != nil {
		return nil, err
	}
	info, err := Stat(root)
	if err != nil {
		return nil, err
	}
	source, err := SnapshotFile(target)
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, &os.PathError{Op: "lstat", Path: target, Err: syscall.ENOENT}
	}
	return &DeletionState{Root: FileID(info), Source: source}, nil
}

// DeletePrepared shares recovery identity checks across canonical owners. The
// caller authorizes the path and supplies its existing unlink/tree operation.
// Recovery never deletes a replacement created after the original was removed.
func DeletePrepared(root, path string, before *DeletionState, recovering bool, remove func(string) error) error {
	if before == nil || before.Source == nil || before.Root == "" {
		return errors.New("Deletion requires its prepared file identity")
	}
	target, err := deletionPath(root, path)
	if err != nil {
		return err
	}
	info, err := Stat(root)
	if err != nil {
		return err
	}
	if FileID(info) != before.Root {
		return ErrFilesChanged
	}
	current, err := SnapshotFile(target)
	if err != nil {
		return err
	}
	if recovering && (current == nil || current.ID != before.Source.ID) {
		return nil
	}
	if current == nil || current.ID != before.Source.ID || current.Version != before.Source.Version {
		return ErrFilesChanged
	}
	return remove(target)
}
