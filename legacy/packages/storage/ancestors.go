package storage

import (
	"errors"
	"os"
	"path/filepath"
)

// MkdirAllDurable confirms each new directory entry before creating descendants.
// Established ancestors are the durability boundary: an existing writable store
// does not require read access to unrelated parents. Failed creation removes only
// empty directories created by this call, so retries can recreate and confirm them.
func MkdirAllDurable(path string, mode os.FileMode, sync func(*os.File) error) error {
	path, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	if err = RealDirectory(path); err != nil {
		return err
	}
	missing := []string{}
	for current := path; ; current = filepath.Dir(current) {
		_, err = os.Lstat(current)
		if err == nil {
			break
		}
		if !os.IsNotExist(err) {
			return err
		}
		missing = append(missing, current)
	}
	created := []string{}
	fail := func(cause error) error {
		for i := len(created) - 1; i >= 0; i-- {
			if err := os.Remove(created[i]); err != nil && !os.IsNotExist(err) {
				return errors.Join(cause, err)
			}
		}
		return cause
	}
	for i := len(missing) - 1; i >= 0; i-- {
		dir := missing[i]
		if err = os.Mkdir(dir, mode); err == nil {
			created = append(created, dir)
		} else if !os.IsExist(err) {
			return fail(err)
		}
		if err = RealDirectory(dir); err != nil {
			return fail(err)
		}
		if err = FlushDirectory(dir, sync); err != nil {
			return fail(err)
		}
		if err = FlushDirectory(filepath.Dir(dir), sync); err != nil {
			return fail(err)
		}
	}
	return nil
}
