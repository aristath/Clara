package storage

import (
	"context"
	"os"
	"syscall"
)

// TryLockDirectory claims an existing real directory without adding a lock file.
// An exclusive owner holds the returned descriptor until its work has settled.
func TryLockDirectory(path string) (*os.File, error) {
	return lockDirectory(context.Background(), path, false)
}

// LockDirectory waits for the same claim and respects cancellation. Neither
// entry point creates missing storage or follows a replacement directory.
func LockDirectory(ctx context.Context, path string) (*os.File, error) {
	return lockDirectory(ctx, path, true)
}

func lockDirectory(ctx context.Context, path string, wait bool) (*os.File, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	identity, err := SnapshotDirectory(path)
	if err != nil {
		return nil, err
	}
	f, err := OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if wait {
		f, err = waitForLock(ctx, f)
	} else {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err != nil {
			_ = f.Close()
		}
	}
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil {
		var current os.FileInfo
		current, err = Stat(path)
		if err == nil && !os.SameFile(info, current) {
			err = syscall.ESTALE
		}
	}
	if err == nil {
		err = identity.Check()
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}
