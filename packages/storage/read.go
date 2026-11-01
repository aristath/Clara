package storage

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

var ErrNotRegular = errors.New("File must be a regular file")

// ReadRegularFile never follows a file or parent-directory symlink, or blocks
// opening a special file. Missing and unavailable files retain their errno.
func ReadRegularFile(path string) ([]byte, error) {
	if err := RealDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, ErrNotRegular
	}
	return io.ReadAll(f)
}

func ReadDirectory(path string) ([]os.DirEntry, error) {
	if err := RealDirectory(path); err != nil {
		return nil, err
	}
	return os.ReadDir(path)
}

func Exists(path string) (bool, error) {
	_, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	return err == nil, err
}

// ResolvePath resolves an existing path or a missing leaf in an existing parent.
// A dangling link is an error, rather than permission to write through it.
func ResolvePath(path string) (string, error) {
	_, err := os.Lstat(path)
	if err == nil {
		return filepath.EvalSymlinks(path)
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, filepath.Base(path)), nil
}

// CanonicalWritePath also resolves missing descendants without creating them.
func CanonicalWritePath(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil {
		return resolved, nil
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	if _, statErr := os.Lstat(path); statErr == nil {
		return "", err
	} else if !os.IsNotExist(statErr) {
		return "", statErr
	}
	parent := filepath.Dir(path)
	if parent == path {
		return "", err
	}
	resolved, err = CanonicalWritePath(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolved, filepath.Base(path)), nil
}
