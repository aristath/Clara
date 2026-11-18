package storage

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

var ErrNotRegular = errors.New("File must be a regular file")

// ReadRange follows caller-authorized links to regular files and reads at most
// length bytes at a known offset. Shrinking files retain their short reads.
func ReadRange(path string, offset, length int64) ([]byte, error) {
	if offset < 0 || length < 0 {
		return nil, &os.PathError{Op: "read", Path: path, Err: syscall.EINVAL}
	}
	f, info, err := OpenReadFile(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	length = min(length, max(0, info.Size()-offset))
	data := make([]byte, length)
	n, err := f.ReadAt(data, offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	return data[:n], nil
}

// OpenReadFile follows caller-authorized links to regular files without blocking
// on special files. Metadata describes the opened descriptor, not a prior stat.
// Private stores that forbid links use OpenRegularFile instead.
func OpenReadFile(path string) (*os.File, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err == nil && info.IsDir() {
		err = &os.PathError{Op: "read", Path: path, Err: syscall.EISDIR}
	}
	if err == nil && !info.Mode().IsRegular() {
		err = ErrNotRegular
	}
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

// ReadRegularFile never follows a file or parent-directory symlink, or blocks
// opening a special file. Missing and unavailable files retain their errno.
func ReadRegularFile(path string) ([]byte, error) {
	f, err := OpenRegularFile(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// OpenRegularFile provides the same private-file policy for streaming readers.
// The caller owns closing the returned descriptor.
func OpenRegularFile(path string) (*os.File, error) {
	if err := RealDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	f := os.NewFile(uintptr(fd), path)
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() {
		f.Close()
		return nil, ErrNotRegular
	}
	return f, nil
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
		// Another writer may have created the missing ancestor after the first
		// lookup. Resolve it again; an actually dangling link still fails here.
		return filepath.EvalSymlinks(path)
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
