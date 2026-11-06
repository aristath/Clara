package workspacefiles

import (
	"os"
	"path/filepath"
	"syscall"

	storage "github.com/aristath/go-storage"
)

// Ordinary tool writes share the scratchpad owner's inode queue and retained
// before/offset receipt. They preserve links and never create missing parents.
func openByteWrite(q Request, path string) (*os.File, string, error) {
	canonical, err := storage.ResolvePath(path)
	if err != nil {
		return nil, "", err
	}
	parent, err := storage.Open(filepath.Dir(canonical))
	if err != nil {
		return nil, "", err
	}
	defer parent.Close()
	info, err := parent.Stat()
	if err != nil {
		return nil, "", err
	}
	id := fileID(info)
	if q.Before != nil && id != q.Before.Root {
		return nil, "", mutationChanged()
	}
	anchored := filepath.Join(storage.DescriptorPath(parent), filepath.Base(canonical))
	if q.Authorize != nil {
		if err := q.Authorize(anchored); err != nil {
			return nil, "", err
		}
	}
	flags := os.O_WRONLY | os.O_APPEND | syscall.O_NONBLOCK | syscall.O_NOFOLLOW
	if q.Before == nil || q.Before.Source == nil {
		flags |= os.O_CREATE
	}
	file, err := storage.OpenFile(anchored, flags, 0666)
	if err != nil {
		return nil, "", err
	}
	info, err = file.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = storage.ErrNotRegular
	}
	if err == nil && q.Authorize != nil {
		err = q.Authorize(storage.DescriptorPath(file))
	}
	if err != nil {
		file.Close()
		return nil, "", err
	}
	return file, id, nil
}
