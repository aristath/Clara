package storage

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
)

func TestExecutableFileFollowsLinksAndRejectsNonExecutableEntries(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "command")
	if err := os.WriteFile(file, []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ExecutableFile(file); !errors.Is(err, syscall.EACCES) {
		t.Fatal(err)
	}
	if err := os.Chmod(file, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "linked")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	if err := ExecutableFile(link); err != nil {
		t.Fatal(err)
	}
	if err := ExecutableFile(root); !errors.Is(err, syscall.EACCES) {
		t.Fatal(err)
	}
	if err := ExecutableFile(filepath.Join(root, "missing")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestConcurrentGeneralDirectoryCreationDoesNotMistakeNewParentsForDanglingLinks(t *testing.T) {
	for range 25 {
		path := filepath.Join(t.TempDir(), "shared", "profile", "nested")
		var workers sync.WaitGroup
		start := make(chan struct{})
		for range 32 {
			workers.Go(func() {
				<-start
				if err := MkdirAll(path, 0700); err != nil {
					t.Error(err)
				}
			})
		}
		close(start)
		workers.Wait()
	}
}

func TestRegularReadsKeepUnavailableDistinctFromMissing(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "record")
	if _, err := ReadRegularFile(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("kept"), 0600); err != nil {
		t.Fatal(err)
	}
	if data, err := ReadRegularFile(path); err != nil || string(data) != "kept" {
		t.Fatal(string(data), err)
	}
	if _, err := ReadRegularFile(filepath.Join(path, "child")); err == nil || errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unavailable became missing: %v", err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRegularFile(link); err == nil {
		t.Fatal("followed a record symlink")
	}
	fifo := filepath.Join(root, "fifo")
	if err := syscall.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRegularFile(fifo); !errors.Is(err, ErrNotRegular) {
		t.Fatal(err)
	}
}
func TestDeletionCanRetryItsFinalFlush(t *testing.T) {
	path := filepath.Join(t.TempDir(), "record")
	if err := os.WriteFile(path, []byte("kept"), 0600); err != nil {
		t.Fatal(err)
	}
	failure := errors.New("flush unavailable")
	if err := RemoveRegular(path, os.Remove, func(*os.File) error { return failure }); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err := RemoveRegular(path, os.Remove, (*os.File).Sync); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Dir(path)); err != nil {
		t.Fatal(err)
	}
	if err := RemoveRegular(path, os.Remove, (*os.File).Sync); err != nil {
		t.Fatal(err)
	}
}
func TestFileUnlinkCannotDeleteDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "empty")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := Unlink(dir); err == nil {
		t.Fatal("deleted directory through file-only primitive")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
}
func TestWriterClaimRetainsPublishedOwnership(t *testing.T) {
	path := filepath.Join(t.TempDir(), "writer.json")
	failure := errors.New("flush unavailable")
	owned, err := ClaimWriter(path, func(f *os.File) error {
		info, e := f.Stat()
		if e != nil {
			return e
		}
		if info.IsDir() {
			return failure
		}
		return f.Sync()
	})
	if !owned || !errors.Is(err, failure) {
		t.Fatal(owned, err)
	}
	if next, err := ClaimWriter(path, (*os.File).Sync); next || !errors.Is(err, ErrWriterLive) {
		t.Fatal(next, err)
	}
	if err := ConfirmPublication(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"pid":0,"identity":"unknown"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if owned, err := ClaimWriter(path, (*os.File).Sync); owned || !errors.Is(err, ErrWriterUnavailable) {
		t.Fatal(owned, err)
	}
}

func TestReplacementPreservesAuthorizedPathPolicy(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "real")
	alias := filepath.Join(root, "alias")
	if err := os.Mkdir(real, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, alias); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "untouched")
	if err := os.WriteFile(outside, []byte("original"), 0666); err != nil {
		t.Fatal(err)
	}
	expected, err := os.Stat(outside)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(alias, "prompt.md")
	if err = os.Symlink(outside, path); err != nil {
		t.Fatal(err)
	}
	if published, err := ReplaceFile(path, []byte("replacement"), 0666); !published || err != nil {
		t.Fatal(published, err)
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != expected.Mode().Perm() {
		t.Fatal(info, err)
	}
	data, err := os.ReadFile(outside)
	if err != nil || string(data) != "original" {
		t.Fatal(string(data), err)
	}
	if published, err := WriteFile(filepath.Join(alias, "private"), []byte("private"), false); published || err == nil {
		t.Fatal("private record policy was weakened", published, err)
	}
}
func TestReplacementReportsPreAndPostPublicationFailures(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "prompt.md")
	failure := errors.New("flush interrupted")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, post := range []bool{false, true} {
		sync := func(f *os.File) error {
			info, err := f.Stat()
			if err != nil {
				return err
			}
			if info.IsDir() == post {
				return failure
			}
			return f.Sync()
		}
		published, err := replaceFile(path, []byte("replacement"), 0666, os.Rename, sync)
		if published != post || !errors.Is(err, failure) {
			t.Fatal(post, published, err)
		}
		expected := "original"
		if post {
			expected = "replacement"
		}
		data, err := os.ReadFile(path)
		if err != nil || string(data) != expected {
			t.Fatal(string(data), err)
		}
		entries, err := os.ReadDir(root)
		if err != nil || len(entries) != 1 {
			t.Fatal(entries, err)
		}
	}
}

func TestGeneralDirectoryCreationPreservesEmptyPathError(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	gotErr, wantErr := MkdirAll("", 0700), os.MkdirAll("", 0700)
	var got, want *os.PathError
	if !errors.As(gotErr, &got) || !errors.As(wantErr, &want) {
		t.Fatalf("expected native empty-path error: got %v, want %v", gotErr, wantErr)
	}
	if got.Op != want.Op || got.Path != want.Path || got.Err != want.Err {
		t.Fatalf("empty-path error changed: got %v, want %v", got, want)
	}
	if err := MkdirAll(".", 0700); err != nil {
		t.Fatalf("explicit working directory rejected: %v", err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("directory creation left unexpected files: %v, %v", entries, err)
	}
}

func TestGeneralDirectoryCreationKeepsAuthorizedSymlinkPaths(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "real")
	alias := filepath.Join(root, "alias")
	if err := os.Mkdir(real, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, alias); err != nil {
		t.Fatal(err)
	}
	if err := MkdirAll(filepath.Join(alias, "new", "nested"), 0777); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(real, "new", "nested")); err != nil || !info.IsDir() {
		t.Fatal(info, err)
	}
	file := filepath.Join(real, "file")
	if err := os.WriteFile(file, []byte("kept"), 0600); err != nil {
		t.Fatal(err)
	}
	var got, want *os.PathError
	if !errors.As(MkdirAll(file, 0777), &got) || !errors.As(os.MkdirAll(file, 0777), &want) || got.Err != want.Err {
		t.Fatal("native non-directory error changed", got, want)
	}
}
