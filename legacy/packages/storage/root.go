package storage

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// OpenInDirectory follows a byte-file symlink as ordinary Open does, while the
// containing directory stays pinned. Clara's runtime already requires Linux procfs.
func OpenInDirectory(directory *os.File, name string) (*os.File, error) {
	if filepath.Base(name) != name || name == "." || name == ".." {
		return nil, fs.ErrInvalid
	}
	return Open(filepath.Join(DescriptorPath(directory), name))
}

// DescriptorPath also works in an admitted child while the owner holds file open.
func DescriptorPath(file *os.File) string {
	return fmt.Sprintf("/proc/%d/fd/%d", os.Getpid(), file.Fd())
}

// Root operations remain anchored to the opened directory through path moves.
func OpenFileInRoot(root *os.Root, name string, flags int, mode fs.FileMode) (*os.File, error) {
	return root.OpenFile(name, flags, mode)
}
func LstatInRoot(root *os.Root, name string) (os.FileInfo, error) { return root.Lstat(name) }
func RemoveInRoot(root *os.Root, name string) error               { return root.Remove(name) }

// UnlinkInRoot removes a file or symlink without following it or removing a
// directory. The parent remains pinned even if its path is moved concurrently.
func UnlinkInRoot(root *os.Root, name string) error {
	directory, err := root.Open(filepath.Dir(name))
	if err != nil {
		return err
	}
	defer directory.Close()
	return syscall.Unlinkat(int(directory.Fd()), filepath.Base(name))
}
func RenameInRoot(root *os.Root, from, to string) error { return root.Rename(from, to) }
func LinkInRoot(root *os.Root, from, to string) error   { return root.Link(from, to) }
func FlushDirectoryInRoot(root *os.Root, name string, sync func(*os.File) error) error {
	return flushDirectory(root.Open, name, sync)
}
func RemoveRegularInRoot(root *os.Root, name string, remove func(string) error, sync func(*os.File) error) error {
	return removeRegular(name, root.Lstat, remove, func() error {
		return FlushDirectoryInRoot(root, filepath.Dir(name), sync)
	})
}
func OpenRegularFileInRoot(root *os.Root, name string) (*os.File, error) {
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = ErrNotRegular
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
func ReadRegularFileInRoot(root *os.Root, name string) ([]byte, error) {
	f, err := OpenRegularFileInRoot(root, name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}
