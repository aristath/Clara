package storage

import (
	"golang.org/x/sys/unix"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// These entrypoints are the filesystem boundary for Go owners. They preserve
// native errors and caller-selected permissions. Private runtime records use
// ReadRegularFile, ReadDirectory and WriteFile; authorized workspace paths may
// follow links and retain their existing permissions through these primitives.
func Open(path string) (*os.File, error) { return os.Open(path) }
func OpenFile(path string, flags int, mode fs.FileMode) (*os.File, error) {
	return os.OpenFile(path, flags, mode)
}
func ReadFile(path string) ([]byte, error) { return os.ReadFile(path) }
func WriteBytes(path string, data []byte, mode fs.FileMode) error {
	return os.WriteFile(path, data, mode)
}
func Stat(path string) (os.FileInfo, error)      { return os.Stat(path) }
func Lstat(path string) (os.FileInfo, error)     { return os.Lstat(path) }
func ReadDir(path string) ([]os.DirEntry, error) { return os.ReadDir(path) }
func Mkdir(path string, mode fs.FileMode) error  { return os.Mkdir(path, mode) }

// MkdirAll preserves caller-authorized symlink paths and native non-directory
// diagnostics while making newly created directory entries durable.
func MkdirAll(path string, mode fs.FileMode) error {
	if path == "" {
		return os.MkdirAll(path, mode)
	}
	if info, err := os.Stat(path); err == nil && !info.IsDir() {
		return os.MkdirAll(path, mode)
	}
	canonical, err := CanonicalWritePath(path)
	if err != nil {
		return err
	}
	return MkdirAllDurable(canonical, mode, (*os.File).Sync)
}
func MkdirTemp(path, pattern string) (string, error)    { return os.MkdirTemp(path, pattern) }
func CreateTemp(path, pattern string) (*os.File, error) { return os.CreateTemp(path, pattern) }
func Rename(from, to string) error                      { return os.Rename(from, to) }
func Link(from, to string) error                        { return os.Link(from, to) }
func Symlink(from, to string) error                     { return os.Symlink(from, to) }
func Readlink(path string) (string, error)              { return os.Readlink(path) }
func Remove(path string) error                          { return os.Remove(path) }
func RemoveAll(path string) error                       { return os.RemoveAll(path) }
func Chmod(path string, mode fs.FileMode) error         { return os.Chmod(path, mode) }
func CanonicalPath(path string) (string, error)         { return filepath.EvalSymlinks(path) }

// ExecutableFile follows links and checks the effective user's execute access,
// including filesystem ACLs. Directories cannot be command executables.
func ExecutableFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return &os.PathError{Op: "access", Path: path, Err: syscall.EACCES}
	}
	if err := unix.Faccessat(unix.AT_FDCWD, path, unix.X_OK, unix.AT_EACCESS); err != nil {
		return &os.PathError{Op: "access", Path: path, Err: err}
	}
	return nil
}

// RemoveRegular confirms a missing file as well as a completed unlink. A retry
// after a failed directory flush is safe, including an already removed parent.
func RemoveRegular(path string, remove func(string) error, sync func(*os.File) error) error {
	dir := filepath.Dir(path)
	if err := RealDirectory(dir); err != nil {
		return err
	}
	if _, err := os.Stat(dir); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	return removeRegular(path, os.Lstat, remove, func() error { return FlushDirectory(dir, sync) })
}
func removeRegular(path string, stat func(string) (os.FileInfo, error), remove func(string) error, flush func() error) error {
	info, err := stat(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if info != nil {
		if !info.Mode().IsRegular() {
			return ErrNotRegular
		}
		if err := remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return flush()
}

// Unlink removes a file or symlink, and never removes a directory.
func Unlink(path string) error { return syscall.Unlink(path) }
