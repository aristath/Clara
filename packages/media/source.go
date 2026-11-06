package media

import (
	"errors"
	"os"

	storage "github.com/aristath/go-storage"
)

// Source keeps the authorized bytes and directory open until streaming or codec
// work finishes. Moving the collection cannot redirect an accepted read.
type Source struct {
	Record    Record
	File      *os.File
	directory *os.File
}

func (s *Source) Close() error { return errors.Join(s.File.Close(), s.directory.Close()) }
func (s *Source) Path() string { return storage.DescriptorPath(s.File) }
func (s *Source) Sync() error  { return syncFile(s.directory) }

func (e *Engine) OpenSource(q Record, id string) (*Source, error) {
	rows, err := e.Visible(q, id)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	row := rows[0]
	directory := text(q["directory"])
	if row.Shared {
		directory = text(q["sharedDirectory"])
	}
	c := e.Catalog(directory)
	dir, err := c.openDirectory()
	if err != nil {
		return nil, err
	}
	file, err := storage.OpenInDirectory(dir, text(row.Record["storageKey"]))
	if err == nil {
		err = c.available()
	}
	if err != nil {
		dir.Close()
		if file != nil {
			file.Close()
		}
		return nil, err
	}
	return &Source{Record: row.Record, File: file, directory: dir}, nil
}

func (o *Owner) OpenSource(q Record, id string) (*Source, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.engine.OpenSource(q, id)
}
