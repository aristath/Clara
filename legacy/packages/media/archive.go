package media

import (
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
)

var archivedWave = regexp.MustCompile(`^[a-z0-9-]{1,100}\.wav$`)
var unlinkArchivedFile = storage.UnlinkInRoot

// OpenArchive binds an admitted stream to the owner's original directory and a
// regular WAV. The opened bytes remain valid if the path moves during streaming.
func (o *Owner) OpenArchive(directory, filename string) (*os.File, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if !archivedWave.MatchString(filename) {
		return nil, errors.New("Invalid breathing preset filename")
	}
	c := o.engine.Catalog(directory)
	if err := c.available(); err != nil {
		return nil, err
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	file, err := storage.OpenRegularFileInRoot(root, filename)
	if err == nil {
		err = c.available()
	}
	if err != nil {
		if file != nil {
			file.Close()
		}
		return nil, err
	}
	return file, nil
}

func archiveJSON(root *os.Root, name string, limit int64) Record {
	file, err := storage.OpenRegularFileInRoot(root, name)
	if err != nil {
		return nil
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || limit >= 0 && info.Size() > limit {
		return nil
	}
	var reader io.Reader = file
	if limit >= 0 {
		reader = io.LimitReader(file, limit+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil
	}
	if limit >= 0 && int64(len(data)) > limit {
		return nil
	}
	var value Record
	if decode(data, &value) != nil {
		return nil
	}
	return value
}

func archiveLabel(value Record) Record {
	label := Record{}
	for _, field := range []string{"displayName", "description"} {
		if value, ok := value[field].(string); ok && (field == "description" || strings.TrimSpace(value) != "") {
			label[field] = value
		}
	}
	for _, field := range []string{"people", "tags"} {
		if isStrings(value[field]) {
			label[field] = value[field]
		}
	}
	return label
}

func archiveLabelBytes(root *os.Root, name string) ([]byte, error) {
	info, err := storage.LstatInRoot(root, name)
	if os.IsNotExist(err) || err == nil && !info.Mode().IsRegular() {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return storage.ReadRegularFileInRoot(root, name)
}

// Archived audio remains manageable even when generator metadata is incomplete.
// The existing media owner supplies directory guards and serializes label edits.
func (c *Catalog) archiveFile(filename string) (Record, error) {
	if !archivedWave.MatchString(filename) {
		return nil, errors.New("Invalid breathing preset filename")
	}
	if err := c.available(); err != nil {
		return nil, err
	}
	root, err := c.openRoot()
	if errors.Is(err, errUnobservedDirectory) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	info, err := storage.LstatInRoot(root, filename)
	if os.IsNotExist(err) {
		return nil, c.available()
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil
	}
	name, created := filename, float64(info.ModTime().UnixMilli())
	metadata := archiveJSON(root, strings.TrimSuffix(filename, ".wav")+".json", 16*1024)
	if value, ok := metadata["displayName"].(string); ok && strings.TrimSpace(value) != "" {
		name = value
	}
	if value, ok := metadata["createdAt"].(string); ok {
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02", time.RFC1123Z, time.RFC1123} {
			if stamp, err := time.Parse(layout, value); err == nil {
				created = float64(stamp.UnixMilli())
				break
			}
		}
	}
	result := Record{"filename": filename, "displayName": name, "sizeBytes": float64(info.Size()), "createdAt": created, "description": "", "people": []any{}, "tags": []any{}}
	if description, ok := metadata["description"].(string); ok {
		prompt, ok := metadata["prompt"].(string)
		if !ok {
			prompt = description
		}
		provenance := Record{"tool": "start_breathing", "prompt": prompt, "job_id": nil, "session_id": nil, "parameters": Record{"cycles": metadata["cyclesRequested"], "duration_seconds": metadata["durationSeconds"], "model_revision": metadata["modelRevision"], "adapter": metadata["adapter"]}}
		for _, pair := range [][2]string{{"jobId", "job_id"}, {"sessionId", "session_id"}} {
			if value, ok := metadata[pair[0]].(string); ok {
				provenance[pair[1]] = value
			}
		}
		result["provenance"] = provenance
	}
	label := archiveLabel(archiveJSON(root, filename+".label.json", -1))
	for key, value := range label {
		result[key] = value
	}
	return result, c.available()
}

func (c *Catalog) archiveList() ([]any, error) {
	if err := c.available(); err != nil {
		return nil, err
	}
	directory, err := c.openDirectory()
	if errors.Is(err, errUnobservedDirectory) {
		return []any{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer directory.Close()
	files, err := directory.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Name() < files[j].Name() })
	result := []any{}
	for _, file := range files {
		if !archivedWave.MatchString(file.Name()) {
			continue
		}
		row, err := c.archiveFile(file.Name())
		if err != nil {
			return nil, err
		}
		if row != nil {
			result = append(result, row)
		}
	}
	return result, c.available()
}

func (c *Catalog) prepareArchiveUpdate(filename string, value any) (Record, error) {
	patch, err := ValidateUpdate(value)
	if err != nil {
		return nil, err
	}
	preset, err := c.archiveFile(filename)
	if err != nil || preset == nil {
		return nil, err
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	name := filename + ".label.json"
	original, err := archiveFingerprint(root, name)
	if err != nil {
		return nil, err
	}
	before, err := archiveLabelBytes(root, name)
	if err != nil {
		return nil, err
	}
	label := Record{}
	var previous Record
	if decode(before, &previous) == nil {
		label = archiveLabel(previous)
	}
	for _, field := range []string{"filename", "description", "people", "tags"} {
		if v, ok := patch[field]; ok {
			key := field
			if field == "filename" {
				key = "displayName"
			}
			label[key] = v
		}
	}
	after, err := encode(label)
	if err != nil {
		return nil, err
	}
	for key, value := range label {
		preset[key] = value
	}
	return Record{"filename": filename, "before": original, "after": string(after) + "\n", "result": preset}, c.available()
}

func (c *Catalog) publishArchiveUpdate(plan Record) (any, error) {
	filename := text(plan["filename"])
	if !archivedWave.MatchString(filename) {
		return nil, errors.New("Invalid breathing preset filename")
	}
	if err := c.available(); err != nil {
		return nil, err
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	original, err := archiveFingerprint(root, filename+".label.json")
	if err != nil {
		return nil, err
	}
	current, err := archiveLabelBytes(root, filename+".label.json")
	if err != nil {
		return nil, err
	}
	if current != nil && string(current) == text(plan["after"]) {
		if err := c.flush(); err != nil {
			return plan["result"], &PublishedError{err}
		}
		return plan["result"], nil
	}
	if original != plan["before"] {
		return nil, ErrMetadataChanged
	}
	preset, err := c.archiveFile(filename)
	if err != nil {
		return nil, err
	}
	if preset == nil {
		return nil, ErrPublicationDeleted
	}
	published, err := storage.AtomicReplaceInRoot(root, filename+".label.json", []byte(text(plan["after"])), func(from, to string) error {
		return replaceFile(root, from, to)
	}, syncFile)
	if err == nil {
		err = c.available()
	}
	if published && err != nil {
		return plan["result"], &PublishedError{err}
	}
	return plan["result"], err
}

func archiveNames(filename string) []string {
	return []string{filename, strings.TrimSuffix(filename, ".wav") + ".json", filename + ".label.json"}
}
func archiveFingerprint(root *os.Root, name string) (any, error) {
	info, err := storage.LstatInRoot(root, name)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return nil, ErrMetadataChanged
	}
	s := signature{size: info.Size(), mtime: info.ModTime().UnixNano()}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		s.inode, s.ctime = stat.Ino, stat.Ctim.Sec*1e9+stat.Ctim.Nsec
	}
	return fmt.Sprintf("%d:%d:%d:%d", s.inode, s.size, s.mtime, s.ctime), nil
}

// Plans live in the existing pending mutation, not a second deletion journal.
// A missing original path is confirmed; a newer replacement is preserved.
func (c *Catalog) prepareArchiveDelete(filename string) (Record, error) {
	preset, err := c.archiveFile(filename)
	if err != nil || preset == nil {
		return nil, err
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	files := Record{}
	for _, name := range archiveNames(filename) {
		token, err := archiveFingerprint(root, name)
		if err != nil {
			return nil, err
		}
		files[name] = token
	}
	return Record{"filename": filename, "files": files}, c.available()
}

func (c *Catalog) deleteArchive(plan Record) (any, error) {
	filename := text(plan["filename"])
	if !archivedWave.MatchString(filename) || object(plan["files"]) == nil {
		return nil, errors.New("Invalid archived audio deletion")
	}
	if err := c.available(); err != nil {
		return nil, err
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	files := object(plan["files"])
	for _, name := range archiveNames(filename) {
		if _, ok := files[name]; !ok {
			return nil, errors.New("Original archived file observation is required")
		}
		current, err := archiveFingerprint(root, name)
		if err != nil {
			return nil, err
		}
		if current != nil && current != files[name] {
			return nil, ErrMetadataChanged
		}
	}
	for _, name := range archiveNames(filename) {
		if err := unlinkArchivedFile(root, name); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		if err := storage.FlushDirectoryInRoot(root, ".", syncFile); err != nil {
			return nil, err
		}
	}
	return true, c.available()
}

func (e *Engine) archive(q Record) (any, error) {
	if text(q["directory"]) == "" {
		return nil, errors.New("Media directory is required")
	}
	c := e.Catalog(text(q["directory"]))
	var record Record
	var err error
	switch q["op"] {
	case "archive-list":
		return c.archiveList()
	case "archive-get":
		record, err = c.archiveFile(text(q["filename"]))
	case "archive-prepare-update":
		record, err = c.prepareArchiveUpdate(text(q["filename"]), q["value"])
	case "archive-publish-update":
		return c.publishArchiveUpdate(object(q["plan"]))
	case "archive-prepare-delete":
		record, err = c.prepareArchiveDelete(text(q["filename"]))
	case "archive-delete":
		return c.deleteArchive(object(q["plan"]))
	default:
		return nil, errors.New("Unknown archived media operation")
	}
	if record == nil {
		return nil, err
	}
	return record, err
}
