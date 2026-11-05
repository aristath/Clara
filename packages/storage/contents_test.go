package storage

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestContentsSpecialFilesCannotBlockWriterOrConfirmation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pipe")
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	for _, operation := range []string{"write", "confirm"} {
		t.Run(operation, func(t *testing.T) {
			done := make(chan error, 1)
			go func() {
				if operation == "write" {
					_, err := WriteContents(path, []byte("bytes"), 0600)
					done <- err
				} else {
					done <- ConfirmFileWrite(path)
				}
			}()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("accepted a FIFO as a regular file")
				}
			case <-time.After(time.Second):
				// Release a regressed blocking open before failing the test.
				f, err := os.OpenFile(path, os.O_RDWR|syscall.O_NONBLOCK, 0)
				if err == nil {
					defer f.Close()
				}
				<-done
				t.Fatal("special file blocked the application")
			}
		})
	}
	reader, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if published, err := WriteContents(path, []byte("bytes"), 0600); published || !errors.Is(err, ErrNotRegular) {
		t.Fatalf("connected FIFO was accepted: published=%v, error=%v", published, err)
	}
}

func TestContentsRetainIdentityPermissionsAndLinks(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.WriteFile(target, []byte("old longer contents"), 0640); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(target)
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
	if published, err := WriteContents(alias, []byte("new"), 0600); err != nil || !published {
		t.Fatalf("%v %v", published, err)
	}
	after, _ := os.Stat(target)
	if !os.SameFile(before, after) || after.Mode().Perm() != 0640 {
		t.Fatalf("identity/permissions changed: %v", after)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "new" {
		t.Fatalf("%q %v", data, err)
	}
	if info, err := os.Lstat(alias); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("link replaced: %v %v", info, err)
	}
	if err := ConfirmFileWrite(alias); err != nil {
		t.Fatal(err)
	}
}

func TestContentsCreateThroughDanglingLinkAndReportUnpublishedFailures(t *testing.T) {
	root := t.TempDir()
	target, alias := filepath.Join(root, "target"), filepath.Join(root, "alias")
	if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
	if published, err := WriteContents(alias, []byte("created"), 0600); err != nil || !published {
		t.Fatalf("%v %v", published, err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "created" {
		t.Fatalf("%q %v", data, err)
	}
	if published, err := WriteContents(root, []byte("bad"), 0600); err == nil || published {
		t.Fatalf("%v %v", published, err)
	}
	if err := ConfirmFileWrite(filepath.Join(root, "missing")); !os.IsNotExist(err) {
		t.Fatalf("%v", err)
	}
}
