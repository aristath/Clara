package storage

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// OpenAppend follows an authorized link while refusing special files that can
// block a writer indefinitely. A missing regular target is created as usual.
func OpenAppend(path string, mode fs.FileMode) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND|syscall.O_NONBLOCK, mode)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = ErrNotRegular
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

// AppendContents follows the authorized target as an ordinary append does,
// retaining its inode and hard links. Owners retain the starting offset for
// interrupted-write recovery; acknowledged bytes and directory entries are flushed.
func AppendContents(path string, data []byte, mode fs.FileMode) (bool, error) {
	f, err := OpenAppend(path, mode)
	if err != nil {
		return false, err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return true, err
	}
	return true, flushFileParent(path)
}

// WriteContents retains an existing file's permissions, identity and symlink
// target, as an ordinary write does. Owners retain complete intended bytes for
// recovery if a write is interrupted; acknowledged contents are fully flushed.
func WriteContents(path string, data []byte, mode fs.FileMode) (bool, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|syscall.O_NONBLOCK, mode)
	if err != nil {
		return false, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = ErrNotRegular
	}
	if err != nil {
		_ = f.Close()
		return false, err
	}
	if err := f.Truncate(0); err != nil {
		_ = f.Close()
		return true, err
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
	f, _, err := OpenReadFile(path)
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
