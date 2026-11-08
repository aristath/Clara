package process

import (
	"errors"
	"fmt"
	"io/fs"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/aristath/go-storage"
)

// Exact child environments also determine executable lookup. Resolving before
// the admission fork must not accidentally use the application's own PATH.
func executable(q Command) (string, error) {
	if !q.ReplaceEnv {
		return q.File, nil
	}
	cwd, err := filepath.Abs(q.Cwd)
	if err != nil {
		return "", err
	}
	if strings.ContainsRune(q.File, '/') {
		if filepath.IsAbs(q.File) {
			return q.File, nil
		}
		return filepath.Join(cwd, q.File), nil
	}
	search := "/usr/bin:/bin"
	if value, ok := q.Env["PATH"]; ok && value != nil {
		search = fmt.Sprint(value)
	}
	directories := filepath.SplitList(search)
	if search == "" {
		directories = []string{""}
	}
	var denied error
	for _, directory := range directories {
		if !filepath.IsAbs(directory) {
			directory = filepath.Join(cwd, directory)
		}
		candidate := filepath.Join(directory, q.File)
		if err := storage.ExecutableFile(candidate); err == nil {
			return candidate, nil
		} else if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			denied = err
		}
	}
	if denied != nil {
		return "", &exec.Error{Name: q.File, Err: denied}
	}
	return "", &exec.Error{Name: q.File, Err: syscall.ENOENT}
}
