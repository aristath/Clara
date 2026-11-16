package storage

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestDirectoryClaimSerializesOwnersWithoutAddingRecords(t *testing.T) {
	root := t.TempDir()
	first, err := TryLockDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if other, err := TryLockDirectory(root); !errors.Is(err, syscall.EWOULDBLOCK) {
		if other != nil {
			other.Close()
		}
		t.Fatal("second directory owner admitted", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if other, err := LockDirectory(ctx, root); !errors.Is(err, context.DeadlineExceeded) {
		if other != nil {
			other.Close()
		}
		t.Fatal("canceled owner admitted", err)
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	next, err := LockDirectory(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("claim added filesystem artifacts", entries, err)
	}
}

func TestDirectoryClaimNeverBootstrapsMissingStorageOrFollowsLinks(t *testing.T) {
	root := t.TempDir()
	missing := filepath.Join(root, "missing")
	if claim, err := TryLockDirectory(missing); !os.IsNotExist(err) {
		if claim != nil {
			claim.Close()
		}
		t.Fatal("missing directory accepted", err)
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatal("missing directory created", err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if claim, err := TryLockDirectory(link); err == nil {
		claim.Close()
		t.Fatal("symlink directory accepted")
	}
}
