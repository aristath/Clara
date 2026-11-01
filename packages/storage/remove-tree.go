package storage

import (
	"os"
	"path/filepath"
)

// RemoveTree confirms recursive removal by flushing the containing directory.
// Parent links retain their authorized meaning; a target link itself is removed.
// Repeating a completed removal also confirms its publication after a lost reply.
func RemoveTree(path string) error {
	return removeTree(path, os.RemoveAll, (*os.File).Sync)
}
func removeTree(path string, remove func(string) error, sync func(*os.File) error) error {
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := remove(filepath.Join(parent, filepath.Base(path))); err != nil {
		return err
	}
	return FlushDirectory(parent, sync)
}
