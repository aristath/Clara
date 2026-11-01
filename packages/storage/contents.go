package storage

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// WriteContents retains an existing file's permissions, identity and symlink
// target, as an ordinary write does. Owners retain complete intended bytes for
// recovery if a write is interrupted; acknowledged contents are fully flushed.
func WriteContents(path string, data []byte, mode fs.FileMode) (bool, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return false, err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return true, err
	}
	return true, flushFileParent(path)
}

// ConfirmFileWrite acknowledges complete bytes observed after an interrupted
// in-place write, including interruption before the file flush or lost replies.
func ConfirmFileWrite(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	err = f.Sync()
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	return flushFileParent(path)
}
func flushFileParent(path string) error {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	return FlushDirectory(filepath.Dir(canonical), (*os.File).Sync)
}
