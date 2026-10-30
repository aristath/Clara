// Package storage provides durable filesystem primitives shared by Clara's Go owners.
package storage

import (
	"errors"
	"os"
	"path/filepath"
)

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
	if err := RealDirectory(dir); err != nil {
		return false, err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return false, errors.New("Runtime records must be regular files")
		}
	} else if !os.IsNotExist(err) {
		return false, err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+"-*.tmp")
	if err != nil {
		return false, err
	}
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
