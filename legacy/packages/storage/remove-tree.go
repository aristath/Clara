package storage

import (
	"os"
	"path/filepath"
	"strings"
)

// RemoveTree confirms recursive removal by flushing the containing directory.
// Parent links retain their authorized meaning; a target link itself is removed.
// Repeating a completed removal also confirms its publication after a lost reply.
func RemoveTree(path string) error {
	return removeTree(path, os.RemoveAll, (*os.File).Sync)
}
func removeTree(path string, remove func(string) error, sync func(*os.File) error) error {
	if path == "" {
		return nil
	}
	separator := string(os.PathSeparator)
	entry := strings.TrimRight(path, separator)
	if entry == "" {
		entry = path
	}
	parent, name := filepath.Split(entry)
	if parent == "" {
		parent = "."
	}
	parent, err := filepath.EvalSymlinks(parent)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	// Join/Dir would clean symlink/.. parents and remove the final dot guard.
	target := strings.TrimSuffix(parent, separator) + separator + name
	if trailing := path[len(entry):]; trailing != "" {
		if _, err := os.Stat(target + trailing); os.IsNotExist(err) {
			return FlushDirectory(parent, sync)
		} else if err != nil {
			return err
		}
	}
	if err := remove(target); err != nil {
		return err
	}
	return FlushDirectory(parent, sync)
}
