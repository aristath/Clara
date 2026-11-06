package media

import (
	"errors"
	"os"
	"path/filepath"

	storage "github.com/aristath/go-storage"
)

var errUnobservedDirectory = errors.New("Original media directory observation is required")

func (c *Catalog) openRoot() (*os.Root, error) {
	path, err := filepath.Abs(c.Directory)
	if err != nil {
		return nil, err
	}
	for _, identity := range c.directories[c.Directory] {
		if identity.Path == path {
			return identity.OpenRoot()
		}
	}
	return nil, errUnobservedDirectory
}

func (c *Catalog) openDirectory() (*os.File, error) {
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.Open(".")
}

// A collection may initially be absent. Bind it to its existing parent until
// first publication, then also retain the collection's original identity.
func (c *Catalog) available() error {
	if c.directories == nil {
		c.directories = storage.DirectoryObservations{}
	}
	if err := c.directories.Check(c.Directory); err != nil {
		return err
	}
	path := c.Directory
	for {
		identity, err := storage.SnapshotDirectory(path)
		if err == nil {
			for _, known := range c.directories[c.Directory] {
				if known.Path == path {
					return nil
				}
			}
			c.directories[c.Directory] = append(c.directories[c.Directory], *identity)
			return nil
		}
		if !os.IsNotExist(err) || filepath.Dir(path) == path {
			return err
		}
		path = filepath.Dir(path)
	}
}

func (o *Owner) Checkpoint() storage.DirectoryObservations {
	o.mu.Lock()
	defer o.mu.Unlock()
	result := storage.DirectoryObservations{}
	for _, catalog := range o.engine.catalogs {
		result.Restore(catalog.directories)
	}
	return result
}

func (o *Owner) Observe(snapshot storage.DirectoryObservations) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for directory, identities := range snapshot {
		c := o.engine.Catalog(directory)
		if c.directories == nil {
			c.directories = storage.DirectoryObservations{}
		}
		c.directories.Restore(storage.DirectoryObservations{directory: identities})
	}
}
