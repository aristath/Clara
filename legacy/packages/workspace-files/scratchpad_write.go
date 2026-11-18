package workspacefiles

import (
	"bytes"
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"syscall"
)

type scratchpadPublished struct{ error }

func (e scratchpadPublished) Unwrap() error { return e.error }

func scratchpadState(path string, mode any) (*fileState, os.FileInfo, error) {
	stat := storage.Lstat
	if mode == "append" {
		stat = storage.Stat
	}
	info, err := stat(path)
	if os.IsNotExist(err) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return snapshot(info), info, nil
}
func scratchpadParent(path string, before *mutationState) (string, error) {
	parent, err := storage.Stat(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	id := fileID(parent)
	if before != nil && id != before.Root {
		return "", mutationChanged()
	}
	return id, nil
}
func prepareScratchpad(q Request, path string) (*j.Object, error) {
	if q.Domain == "file-write" {
		file, parent, err := openByteWrite(q, path)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return nil, err
		}
		state := snapshot(info)
		return j.New("key", path, "root", parent, "source", j.New("id", state.ID, "version", state.Version, "payload", state.Payload), "offset", info.Size()), nil
	}
	if q.Before != nil {
		if _, err := scratchpadParent(path, q.Before); err != nil {
			return nil, err
		}
	} else if err := storage.MkdirAll(filepath.Dir(path), 0777); err != nil {
		if errors.Is(err, syscall.ENOTDIR) {
			if parent, e := storage.Stat(filepath.Dir(path)); e == nil && !parent.IsDir() {
				return nil, &os.PathError{Op: "mkdir", Path: filepath.Dir(path), Err: syscall.EEXIST}
			}
		}
		return nil, err
	}
	if q.Mode == "append" {
		// Reserve the actual inode before Core queues the mutation. This also
		// resolves two dangling links to the same newly created append target.
		f, err := storage.OpenAppend(path, 0666)
		if err != nil {
			return nil, err
		}
		if err := f.Close(); err != nil {
			return nil, err
		}
	}
	parentPath, err := storage.CanonicalPath(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	key := filepath.Join(parentPath, filepath.Base(path))
	source, info, err := scratchpadState(path, q.Mode)
	if err != nil {
		return nil, err
	}
	parent, err := scratchpadParent(path, q.Before)
	if err != nil {
		return nil, err
	}
	var state any
	offset := int64(0)
	if source != nil {
		state = j.New("id", source.ID, "version", source.Version, "payload", source.Payload)
		offset = info.Size()
	}
	return j.New("key", key, "root", parent, "source", state, "offset", offset), nil
}
func writeScratchpad(q Request, display string) (value any, err error) {
	defer func() {
		var errno syscall.Errno
		var pending scratchpadPublished
		if q.Recovering && err != nil && (q.Domain == "file-write" || errors.As(err, &errno)) && !errors.As(err, &pending) {
			err = scratchpadPublished{err} // Retain an uncertain mutation until its files are readable again.
		}
	}()
	if q.Before == nil {
		return nil, errors.New("Scratchpad write requires its prepared file identity")
	}
	mode := "overwrite"
	if q.Mode == "append" {
		mode = "append"
	}
	path, data := j.UTF8(display), []byte(j.UTF8(q.Content))
	var source *fileState
	var info os.FileInfo
	if q.Domain == "file-write" {
		var file *os.File
		file, _, err = openByteWrite(q, path)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		// Snapshot, recovery and publication address the same opened inode.
		path = storage.DescriptorPath(file)
		info, err = file.Stat()
		if err == nil {
			source = snapshot(info)
		}
	} else {
		if _, err = scratchpadParent(path, q.Before); err != nil {
			return nil, err
		}
		source, info, err = scratchpadState(path, mode)
	}
	if err != nil {
		return nil, err
	}
	if mode == "overwrite" && info != nil && info.IsDir() {
		return nil, &os.PathError{Op: "rename", Path: path, Err: syscall.EISDIR}
	}
	result := j.New("path", display, "bytes", len(data), "mode", mode)
	if !q.Recovering && !sameState(source, q.Before.Source) {
		return j.New("retry", true), nil // No bytes changed; prepare the current state.
	}
	if q.Recovering {
		if mode == "append" {
			if q.Before.Source != nil && !sameFile(source, q.Before.Source) {
				return nil, mutationChanged()
			}
			if source != nil {
				applied := min(info.Size()-q.Before.Offset, int64(len(data)))
				if applied < 0 {
					return nil, mutationChanged()
				}
				prefix, err := storage.ReadRange(path, q.Before.Offset, applied)
				if err != nil {
					return nil, err
				}
				if !bytes.Equal(prefix, data[:applied]) {
					return nil, mutationChanged()
				}
				data = data[applied:]
				if len(data) == 0 {
					return scratchpadWritten(result, true, storage.ConfirmFileWrite(path))
				}
			}
		} else {
			if q.Domain == "file-write" && !sameFile(source, q.Before.Source) {
				return nil, mutationChanged()
			}
			if source != nil && info.Mode().IsRegular() && info.Size() == int64(len(data)) {
				current, err := storage.ReadRange(path, 0, int64(len(data)))
				if err != nil {
					return nil, err
				}
				if bytes.Equal(current, data) {
					if q.Domain == "file-write" {
						return scratchpadWritten(result, true, storage.ConfirmFileWrite(path))
					}
					return scratchpadWritten(result, true, storage.FlushDirectory(filepath.Dir(path), (*os.File).Sync))
				}
			}
			if !sameState(source, q.Before.Source) {
				// Resume an interrupted in-place truncate/write only when its
				// prepared inode contains an exact prefix of the intended bytes.
				if q.Domain != "file-write" || info.Size() > int64(len(data)) {
					return nil, mutationChanged()
				}
				current, err := storage.ReadRange(path, 0, info.Size())
				if err != nil {
					return nil, err
				}
				if !bytes.Equal(current, data[:len(current)]) {
					return nil, mutationChanged()
				}
			}
		}
	}
	write := storage.ReplaceFile
	if q.Domain == "file-write" {
		write = storage.WriteContents
	}
	if mode == "append" {
		write = storage.AppendContents
	}
	published, err := write(path, data, 0666)
	return scratchpadWritten(result, published, err)
}
func scratchpadWritten(result *j.Object, published bool, err error) (any, error) {
	if err != nil && published {
		return nil, scratchpadPublished{err}
	}
	return result, err
}
