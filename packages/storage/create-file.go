package storage

import "os"

// CreateFile atomically publishes a complete file only if its destination is
// absent. Parent symlinks resolve to their authorized directory, as in
// ReplaceFile. An existing destination (including a dangling symlink) is never
// replaced. Publication is reported separately from the final directory flush.
func CreateFile(path string, data []byte, mode os.FileMode) (bool, error) {
	return replaceFile(path, data, mode, os.Link, (*os.File).Sync)
}
