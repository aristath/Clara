package media

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	storage "github.com/aristath/go-storage"
)

// Source keeps the authorized bytes and directory open until streaming or codec
// work finishes. Moving the collection cannot redirect an accepted read.
type Source struct {
	Record    Record
	File      *os.File
	Name      string // Canonical local filename or app-owned asset ID.
	directory *os.File
}

func (s *Source) Close() error {
	var fileErr, dirErr error
	if s.File != nil {
		fileErr = s.File.Close()
	}
	if s.directory != nil {
		dirErr = s.directory.Close()
	}
	return errors.Join(fileErr, dirErr)
}
func (s *Source) Path() string { return storage.DescriptorPath(s.File) }
func (s *Source) Sync() error  { return syncFile(s.directory) }

func (e *Engine) source(q Record, id string) (*Source, error) {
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
	if validImageReference(row.Record) {
		if err := c.available(); err != nil {
			dir.Close()
			return nil, err
		}
		return &Source{Record: row.Record, Name: text(row.Record["id"]), directory: dir}, nil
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
	return &Source{Record: row.Record, File: file, Name: filepath.Join(directory, text(row.Record["storageKey"])), directory: dir}, nil
}

func (e *Engine) OpenSource(ctx context.Context, q Record, id string) (*Source, error) {
	source, err := e.source(q, id)
	if err == nil && source != nil && source.File == nil {
		source.Close()
		return nil, errors.New("An image reference requires the application's authenticated source resolver")
	}
	return source, err
}

func (o *Owner) OpenSource(ctx context.Context, q Record, id string) (*Source, error) {
	o.mu.Lock()
	source, err := o.engine.source(q, id)
	o.mu.Unlock()
	if err != nil || source == nil || source.File != nil {
		return source, err
	}
	if o.ImageSource == nil {
		source.Close()
		return nil, errors.New("The image application source is unavailable")
	}
	source.File, err = o.ImageSource(ctx, cloneRecord(source.Record))
	if err != nil || source.File == nil {
		source.Close()
		if err == nil {
			err = errors.New("The image application returned no source")
		}
		return nil, err
	}
	return source, nil
}
