package workspacefiles

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	storage "github.com/aristath/go-storage"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/text/encoding/unicode"
)

func timestamp(info os.FileInfo) string {
	at := info.ModTime()
	// Node's Stats.mtime rounds its floating-point millisecond timestamp.
	ms := float64(at.Unix())*1000 + float64(at.Nanosecond())/1e6
	return time.UnixMilli(int64(math.Floor(ms + 0.5))).UTC().Format("2006-01-02T15:04:05.000Z")
}
func entry(relative, absolute string) (Entry, error) {
	info, err := storage.Stat(absolute)
	if err != nil {
		return Entry{}, err
	}
	row := Entry{Name: filepath.Base(absolute), Path: relative, Type: "file", UpdatedAt: timestamp(info)}
	if info.IsDir() {
		row.Type = "dir"
	}
	if info.Mode().IsRegular() {
		size := info.Size()
		row.SizeBytes = &size
		row.Extension = extension(row.Name)
		row.TextLike = textExtensions[row.Extension]
		row.Image = isImage(row.Name)
	}
	return row, nil
}
func (w Workspace) List(path string) (Listing, error) {
	t, err := w.resolve(path, true, false)
	if err != nil {
		return Listing{}, err
	}
	info, err := storage.Stat(t.absolute)
	if err != nil {
		return Listing{}, err
	}
	if !info.IsDir() {
		return Listing{}, errors.New("Path is not a directory")
	}
	entries, err := storage.ReadDir(t.absolute)
	if err != nil {
		return Listing{}, err
	}
	listing := Listing{Path: t.relative, Entries: []Entry{}}
	if t.relative != "" {
		parent := filepath.Dir(t.relative)
		if parent == "." {
			parent = ""
		}
		listing.ParentPath = &parent
	}
	for _, child := range entries {
		if child.Type()&os.ModeSymlink != 0 || !child.IsDir() && !child.Type().IsRegular() {
			continue
		}
		if w.otherUser(filepath.Join(t.canonical, child.Name())) {
			continue
		}
		row, err := entry(filepath.Join(t.relative, child.Name()), filepath.Join(t.absolute, child.Name()))
		if err != nil {
			return Listing{}, err
		}
		listing.Entries = append(listing.Entries, row)
	}
	// Locale-sensitive display ordering remains in the JS caller, as before.
	return listing, nil
}
func (w Workspace) regularFile(path string) (target, os.FileInfo, error) {
	t, err := w.resolve(path, true, false)
	if err != nil {
		return target{}, nil, err
	}
	info, err := storage.Stat(t.absolute)
	if err != nil {
		return target{}, nil, err
	}
	if !info.Mode().IsRegular() {
		return target{}, nil, errors.New("Path is not a file")
	}
	return t, info, nil
}
func (w Workspace) Read(path string, maxBytes any) (Content, error) {
	t, info, err := w.regularFile(path)
	if err != nil {
		return Content{}, err
	}
	maximum := float64(1_000_000)
	switch v := maxBytes.(type) {
	case float64:
		maximum = v
	case string:
		if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
			maximum = n
		}
	}
	if math.IsNaN(maximum) {
		maximum = 1_000_000
	}
	maximum = math.Max(1, math.Min(5_000_000, math.Floor(maximum)))
	file, err := storage.Open(t.absolute)
	if err != nil {
		return Content{}, err
	}
	defer file.Close()
	prefix := make([]byte, min(info.Size(), int64(maximum)))
	n, err := file.Read(prefix)
	if err != nil && err != io.EOF {
		return Content{}, err
	}
	prefix = prefix[:n]
	textLike := textExtensions[extension(t.absolute)] && !bytes.ContainsRune(prefix, 0)
	text := ""
	if textLike {
		decoded, err := unicode.UTF8.NewDecoder().Bytes(prefix)
		if err != nil {
			return Content{}, err
		}
		text = string(decoded)
	}
	return Content{
		Path:      t.relative,
		Name:      filepath.Base(t.absolute),
		SizeBytes: info.Size(),
		UpdatedAt: timestamp(info),
		Extension: extension(t.absolute),
		MimeType:  MimeType(t.absolute),
		TextLike:  textLike,
		Image:     isImage(t.absolute),
		Content:   text,
		Truncated: info.Size() > int64(maximum),
		ReadOnly:  w.authorize(t.relative, true) != nil || w.authorize(t.canonical, true) != nil,
	}, nil
}
func (w Workspace) Directory(path string) (Entry, error) {
	t, err := w.resolve(path, false, true)
	if err != nil {
		return Entry{}, err
	}
	if err = storage.MkdirAll(t.absolute, 0777); err != nil {
		if errors.Is(err, syscall.ENOTDIR) {
			if info, statErr := storage.Stat(t.absolute); statErr == nil && !info.IsDir() {
				return Entry{}, &os.PathError{Op: "mkdir", Path: t.absolute, Err: syscall.EEXIST}
			}
		}
		return Entry{}, err
	}
	return entry(t.relative, t.absolute)
}
func (w Workspace) Rename(path, nextPath string) (Entry, error) {
	source, err := w.resolve(path, true, true)
	if err != nil {
		return Entry{}, err
	}
	dest, err := w.resolve(nextPath, false, true)
	if err != nil {
		return Entry{}, err
	}
	if source.relative == "" || dest.relative == "" {
		return Entry{}, errors.New("Cannot rename the workspace root")
	}
	if _, err = storage.Stat(dest.absolute); err == nil {
		return Entry{}, errors.New("Destination already exists")
	} else if !os.IsNotExist(err) {
		return Entry{}, err
	}
	if err = storage.MkdirAll(filepath.Dir(dest.absolute), 0777); err != nil {
		return Entry{}, err
	}
	if err = storage.Rename(source.absolute, dest.absolute); err != nil {
		return Entry{}, err
	}
	return entry(dest.relative, dest.absolute)
}
func (w Workspace) Delete(path string) (map[string]string, error) {
	t, err := w.resolve(path, true, true)
	if err != nil {
		return nil, err
	}
	if t.relative == "" {
		return nil, errors.New("Cannot delete the workspace root")
	}
	if _, err = storage.Lstat(t.absolute); err != nil {
		return nil, err
	}
	if err = storage.RemoveAll(t.absolute); err != nil {
		return nil, err
	}
	return map[string]string{"path": t.relative}, nil
}
func (w Workspace) Inspect(path string) (File, error) {
	t, info, err := w.regularFile(path)
	if err != nil {
		return File{}, err
	}
	return File{Path: t.relative, AbsolutePath: t.absolute, Filename: filepath.Base(t.absolute), SizeBytes: info.Size(), MimeType: MimeType(t.absolute)}, nil
}

// PrepareWrite authorizes before the caller consumes or writes any upload bytes.
// Node retains byte transport; the Go owner validates and inspects destinations.
func (w Workspace) PrepareWrite(path string) (map[string]string, error) {
	t, err := w.resolve(path, false, true)
	if err != nil {
		return nil, err
	}
	if err = storage.MkdirAll(filepath.Dir(t.absolute), 0777); err != nil {
		return nil, err
	}
	return map[string]string{"absolutePath": t.absolute}, nil
}
func (w Workspace) PublishStream(path, staged string) (Entry, error) {
	t, err := w.resolve(path, false, true)
	if err != nil {
		return Entry{}, err
	}
	if err = storage.Link(staged, t.absolute); err != nil {
		if !os.IsExist(err) {
			return Entry{}, err
		}
		// A lost reply may follow successful publication. Only this staging
		// file's hard link is ours; an unrelated destination remains a collision.
		source, sourceErr := storage.Lstat(staged)
		dest, destErr := storage.Lstat(t.absolute)
		if sourceErr != nil || destErr != nil || !os.SameFile(source, dest) {
			return Entry{}, err
		}
	}
	return entry(t.relative, t.absolute)
}
func existingPublication(t target, info os.FileInfo, sha string) (Entry, error) {
	if !info.Mode().IsRegular() {
		return Entry{}, errors.New("Destination is not a file")
	}
	file, err := storage.Open(t.absolute)
	if err != nil {
		return Entry{}, err
	}
	hash := sha256.New()
	_, err = io.Copy(hash, file)
	closeErr := file.Close()
	if err != nil {
		return Entry{}, err
	}
	if closeErr != nil {
		return Entry{}, closeErr
	}
	if hex.EncodeToString(hash.Sum(nil)) != sha {
		return Entry{}, errors.New("Destination already exists")
	}
	return entry(t.relative, t.absolute)
}
func (w Workspace) Publish(path, staged string, overwrite bool, sha string) (Entry, error) {
	t, err := w.resolve(path, false, true)
	if err != nil {
		return Entry{}, err
	}
	if t.relative == "" {
		return Entry{}, errors.New("A file path is required")
	}
	if err = storage.MkdirAll(filepath.Dir(t.absolute), 0777); err != nil {
		return Entry{}, err
	}
	info, err := storage.Stat(t.absolute)
	if err != nil && !os.IsNotExist(err) {
		return Entry{}, err
	}
	if err == nil {
		if !info.Mode().IsRegular() {
			return Entry{}, errors.New("Destination is not a file")
		}
		if !overwrite {
			return existingPublication(t, info, sha)
		}
		random := make([]byte, 16)
		if _, err = rand.Read(random); err != nil {
			return Entry{}, err
		}
		temporary := filepath.Join(filepath.Dir(t.absolute), "."+filepath.Base(t.absolute)+".upload-"+hex.EncodeToString(random))
		defer storage.Remove(temporary)
		if err = storage.Link(staged, temporary); err != nil {
			return Entry{}, err
		}
		if err = storage.Rename(temporary, t.absolute); err != nil {
			return Entry{}, err
		}
	} else if err = storage.Link(staged, t.absolute); err != nil {
		return Entry{}, err
	}
	return entry(t.relative, t.absolute)
}
