// Package storage provides durable filesystem primitives shared by Clara's Go owners.
package storage

import (
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const (
	writeTemporaryPrefix     = ".write-"
	directoryTemporaryPrefix = ".publish-"
	temporarySuffix          = ".tmp"
)

// IsTemporaryName identifies basenames reserved for storage's publication
// artifacts. Owners can skip these when discovering accepted records.
func IsTemporaryName(name string) bool {
	if filepath.Base(name) != name || !strings.HasSuffix(name, temporarySuffix) {
		return false
	}
	for _, prefix := range []string{writeTemporaryPrefix, directoryTemporaryPrefix} {
		if strings.HasPrefix(name, prefix) && len(name) > len(prefix)+len(temporarySuffix) {
			return true
		}
	}
	return false
}

func RealDirectory(path string) error {
	path, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	for {
		info, err := os.Lstat(path)
		if err == nil {
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return errors.New("Each runtime directory must be a real directory, not a symlink")
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		parent := filepath.Dir(path)
		if parent == path {
			return nil
		}
		path = parent
	}
}
func FlushDirectory(path string, sync func(*os.File) error) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return sync(f)
}

// AtomicWrite reports publication separately from its final directory flush.
// Owners decide how a post-publication failure is recovered. The supplied
// publish/sync operations also let their existing fault tests exercise this boundary.
func AtomicWrite(path string, data []byte, publish func(string, string) error, sync func(*os.File) error) (bool, error) {
	dir := filepath.Dir(path)
	if err := MkdirAllDurable(dir, 0700, sync); err != nil {
		return false, err
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return false, errors.New("Runtime records must be regular files")
		}
	} else if !os.IsNotExist(err) {
		return false, err
	}
	return publishBytes(path, data, 0600, publish, sync)
}

// ReplaceFile publishes complete bytes to an authorized path. Parent symlinks
// resolve to their existing directory; a destination symlink is replaced rather
// than followed, as with rename. Mode is filtered by the process umask.
func ReplaceFile(path string, data []byte, mode os.FileMode) (bool, error) {
	return replaceFile(path, data, mode, os.Rename, (*os.File).Sync)
}

// ReplaceFilePreservingMode retains an existing file's permissions even when
// the writer has a more restrictive umask. Mode changes are flushed before
// publication; new files should use ReplaceFile's umask-filtered mode.
func ReplaceFilePreservingMode(path string, data []byte, mode os.FileMode) (bool, error) {
	return replaceFile(path, data, mode, os.Rename, func(f *os.File) error {
		info, err := f.Stat()
		if err != nil {
			return err
		}
		if !info.IsDir() {
			if err = f.Chmod(mode); err != nil {
				return err
			}
		}
		return f.Sync()
	})
}
func replaceFile(path string, data []byte, mode os.FileMode, publish func(string, string) error, sync func(*os.File) error) (bool, error) {
	dir, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return false, err
	}
	return publishBytes(filepath.Join(dir, filepath.Base(path)), data, mode, publish, sync)
}

func publishBytes(path string, data []byte, mode os.FileMode, publish func(string, string) error, sync func(*os.File) error) (bool, error) {
	dir := filepath.Dir(path)
	var f *os.File
	for {
		var err error
		f, err = os.OpenFile(filepath.Join(dir, writeTemporaryPrefix+rand.Text()+temporarySuffix), os.O_CREATE|os.O_EXCL|os.O_RDWR, mode)
		if os.IsExist(err) {
			continue
		}
		if err != nil {
			return false, err
		}
		break
	}
	var err error
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = sync(f)
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return false, err
	}
	if err = publish(f.Name(), path); err != nil {
		return false, err
	}
	return true, FlushDirectory(dir, sync)
}
