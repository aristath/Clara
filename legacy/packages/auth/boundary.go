package auth

import (
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
)

func directoryValue(d *storage.DirectoryIdentity) any {
	if d == nil {
		return nil
	}
	return j.New("path", d.Path, "id", d.ID)
}
func (s *store) checkDirectory(value *j.Object) error {
	if value == nil {
		return nil
	}
	d := &storage.DirectoryIdentity{Path: text(value.Get("path")), ID: text(value.Get("id"))}
	path, err := storage.CanonicalWritePath(s.Shared)
	if err != nil {
		return err
	}
	if d.Path != path {
		return errors.New("Authentication storage moved; restore the original shared directory before retrying")
	}
	s.Directory = d
	return d.Check()
}
func (s *store) snapshot() error {
	path, err := storage.CanonicalWritePath(s.Shared)
	if err != nil {
		return err
	}
	d, err := storage.SnapshotDirectory(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	s.Directory = d
	return nil
}
