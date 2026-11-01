package storage

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// DirectoryIdentity binds retained work to an existing runtime directory, across
// worker restarts. The identifier is text so JSON transports preserve every bit.
type DirectoryIdentity struct {
	Path string `json:"path"`
	ID   string `json:"id"`
}

func SnapshotDirectory(path string) (*DirectoryIdentity, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err = RealDirectory(path); err != nil {
		return nil, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil, errors.New("Runtime directory identity is unavailable")
	}
	return &DirectoryIdentity{Path: path, ID: fmt.Sprintf("%d:%d", stat.Dev, stat.Ino)}, nil
}

// Check refuses replacement trees rather than treating them as an empty store.
// Restoring the original directory allows retained work to resume.
func (d *DirectoryIdentity) Check() error {
	if d == nil || d.ID == "" {
		return errors.New("Original runtime directory identity is required")
	}
	current, err := SnapshotDirectory(d.Path)
	if err != nil {
		return err
	}
	if current.ID != d.ID {
		return fmt.Errorf("Runtime directory changed: restore the original storage at %s", d.Path)
	}
	return nil
}
