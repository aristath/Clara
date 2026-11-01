package storage

import (
	"fmt"
	"golang.org/x/sys/unix"
	"io/fs"
	"os"
	"path/filepath"
)

// WriteFile publishes complete private bytes, optionally without replacing an
// existing file. A true result means publication happened, even if flushing failed.
func WriteFile(path string, data []byte, exclusive bool) (bool, error) {
	publish := os.Rename
	if exclusive {
		publish = os.Link
	}
	return AtomicWrite(path, data, publish, (*os.File).Sync)
}

// ConfirmPublication retries the directory flush after an already visible write.
func ConfirmPublication(path string) error {
	if err := RealDirectory(filepath.Dir(path)); err != nil {
		return err
	}
	return FlushDirectory(filepath.Dir(path), (*os.File).Sync)
}

// PublishDirectory makes a complete set of relative files visible together.
// It never replaces an existing directory, including an empty one. Formats,
// filenames and version selection are the calling domain's responsibility.
func PublishDirectory(path string, files map[string][]byte) (bool, error) {
	return publishDirectory(path, files, func(from, to string) error {
		if err := unix.Renameat2(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_NOREPLACE); err != nil {
			return &os.LinkError{Op: "rename", Old: from, New: to, Err: err}
		}
		return nil
	}, (*os.File).Sync)
}

func publishDirectory(path string, files map[string][]byte, publish func(string, string) error, sync func(*os.File) error) (bool, error) {
	for name := range files {
		if name == "." || !filepath.IsLocal(name) {
			return false, fmt.Errorf("File path must stay inside its directory: %s", name)
		}
	}
	parent := filepath.Dir(path)
	if err := RealDirectory(parent); err != nil {
		return false, err
	}
	if err := MkdirAllDurable(parent, 0700, sync); err != nil {
		return false, err
	}
	stage, err := os.MkdirTemp(parent, directoryTemporaryPrefix+"*"+temporarySuffix)
	if err != nil {
		return false, err
	}
	defer os.RemoveAll(stage)
	for name, data := range files {
		if _, err := AtomicWrite(filepath.Join(stage, name), data, os.Link, sync); err != nil {
			return false, err
		}
	}
	// Flush every staged directory, including newly created intermediate parents.
	var directories []string
	err = filepath.WalkDir(stage, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() {
			directories = append(directories, path)
		}
		return err
	})
	if err != nil {
		return false, err
	}
	for i := len(directories) - 1; i >= 0; i-- {
		if err := FlushDirectory(directories[i], sync); err != nil {
			return false, err
		}
	}
	if err := publish(stage, path); err != nil {
		return false, err
	}
	return true, FlushDirectory(parent, sync)
}
