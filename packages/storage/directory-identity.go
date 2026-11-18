package storage

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// DirectoryIdentity binds retained work to an existing runtime directory, across
// worker restarts. The identifier is text so JSON transports preserve every bit.
type DirectoryIdentity struct {
	Path string `json:"path"`
	ID   string `json:"id"`
}

func SnapshotDirectory(path string) (*DirectoryIdentity, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err = RealDirectory(path); err != nil {
		return nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	id, err := directoryID(file)
	if err != nil {
		return nil, err
	}
	return &DirectoryIdentity{Path: path, ID: id}, nil
}

func directoryID(file *os.File) (string, error) {
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", errors.New("Runtime directory identity is unavailable")
	}
	var filesystem syscall.Statfs_t
	if err := syscall.Fstatfs(int(file.Fd()), &filesystem); err != nil {
		return "", err
	}
	// Mount device numbers can change after reboot or container recreation.
	return fmt.Sprintf("%x:%x:%d", uint32(filesystem.Fsid.X__val[0]), uint32(filesystem.Fsid.X__val[1]), stat.Ino), nil
}

// Check refuses replacement trees rather than treating them as an empty store.
// Restoring the original directory allows retained work to resume.
func (d *DirectoryIdentity) Check() error {
	if d == nil || d.ID == "" {
		return errors.New("Original runtime directory identity is required")
	}
	current, err := SnapshotDirectory(d.Path)
	if err != nil {
		return err
	}
	if current.ID != d.ID {
		return directoryChanged{d.Path}
	}
	return nil
}

type directoryChanged struct{ path string }

func (e directoryChanged) Error() string {
	return fmt.Sprintf("Runtime directory changed: restore the original storage at %s", e.path)
}
func (e directoryChanged) Unwrap() error { return syscall.ESTALE }

// OpenRoot pins operations to the observed directory even if its pathname is
// moved later. Verify the opened directory as well as the named source.
func (d *DirectoryIdentity) OpenRoot() (*os.Root, error) {
	if err := d.Check(); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(d.Path)
	if err != nil {
		return nil, err
	}
	file, err := root.Open(".")
	if err == nil {
		var id string
		id, err = directoryID(file)
		file.Close()
		if err == nil && id != d.ID {
			err = directoryChanged{d.Path}
		}
	}
	if err != nil {
		root.Close()
		return nil, err
	}
	return root, nil
}

// DirectoryObservations retains original identities for stores with multiple
// fixed collections. Callers serialize access and retain Snapshot across restart.
type DirectoryObservations map[string][]DirectoryIdentity

func (observed DirectoryObservations) Check(root string) error {
	for _, identity := range observed[root] {
		if err := identity.Check(); err != nil {
			return err
		}
	}
	return nil
}
func (observed DirectoryObservations) Remember(root string, collections ...string) error {
	if observed[root] != nil {
		return observed.Check(root)
	}
	identities := []DirectoryIdentity{}
	for _, name := range append([]string{"."}, collections...) {
		identity, err := SnapshotDirectory(filepath.Join(root, name))
		if err != nil {
			return err
		}
		identities = append(identities, *identity)
	}
	observed[root] = identities
	return nil
}
func (observed DirectoryObservations) Snapshot() DirectoryObservations {
	result := DirectoryObservations{}
	for root, identities := range observed {
		result[root] = append([]DirectoryIdentity{}, identities...)
	}
	return result
}
func (observed DirectoryObservations) Restore(snapshot DirectoryObservations) {
	for root, identities := range snapshot {
		if observed[root] == nil {
			observed[root] = append([]DirectoryIdentity{}, identities...)
		}
	}
}
