package conversations

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	textunicode "golang.org/x/text/encoding/unicode"
)

func autonomyTopic(value any) bool {
	name, ok := value.(string)
	return ok && strings.HasSuffix(name, ".md") && !strings.HasPrefix(name, ".") && !strings.ContainsAny(name, "/\\\x00\r\n")
}

func autonomyTopicKey(value any) (string, error) {
	if !autonomyTopic(value) {
		return "", errors.New("A topic name must be a Markdown filename without a directory")
	}
	return autonomyHash(str(value)), nil
}

func (a *autonomyRequest) topic() (any, error) {
	command := str(a.q.Get("command"))
	name := a.q.Get("name")
	if command == "valid" {
		return autonomyTopic(name), nil
	}
	if command == "key" {
		return autonomyTopicKey(name)
	}
	root := str(a.q.Get("directory"))
	if command != "list" {
		if _, err := autonomyTopicKey(name); err != nil {
			return nil, err
		}
	}
	if err := a.directory(root); err != nil {
		return nil, stateStorage(err)
	}
	path := filepath.Join(root, j.UTF8(str(name)))
	files := a.guard.Ensure("files")
	before := obj(a.q.Get("before"))
	deletion := func() any {
		if strings.HasPrefix(str(files.Get(path)), "deleted:") {
			return files.Get(path)
		}
		return nil
	}
	read := func() (any, error) {
		data, err := storage.ReadRegularFile(path)
		if files.Has(path) && (errors.Is(err, storage.ErrNotRegular) || errors.Is(err, syscall.ELOOP)) {
			return nil, stateStorage(err)
		}
		creating := command == "prepare" && a.q.Get("mutation") == "write" && truth(a.q.Get("create"))
		if creating && (errors.Is(err, storage.ErrNotRegular) || errors.Is(err, syscall.ELOOP)) {
			return nil, errors.New("Runtime records must be regular files")
		}
		if errors.Is(err, storage.ErrNotRegular) {
			return nil, errors.New("A subconscious topic must be a regular file")
		}
		if os.IsNotExist(err) {
			recoveringDelete := command == "delete" && truth(a.q.Get("recovering")) && before.Get("fingerprint") != nil
			if files.Has(path) && deletion() == nil && !recoveringDelete {
				return nil, stateStorage(errors.New("Subconscious topic is unavailable; restore the file before resuming"))
			}
			return nil, nil
		}
		if err != nil {
			return nil, stateStorage(err)
		}
		if deletion() == nil {
			files.Set(path, true)
		}
		decoded, err := textunicode.UTF8.NewDecoder().Bytes(data)
		return string(decoded), stateStorage(err)
	}

	if command == "prepare" {
		if a.q.Get("mutation") == "write" && truth(a.q.Get("create")) {
			if err := storage.MkdirAllDurable(root, 0700, (*os.File).Sync); err != nil {
				return nil, stateStorage(err)
			}
			if err := a.directory(root); err != nil {
				return nil, stateStorage(err)
			}
		}
		content, err := read()
		if err != nil {
			return nil, err
		}
		if a.q.Get("mutation") == "write" {
			if truth(a.q.Get("create")) && content != nil {
				return nil, &os.PathError{Op: "create", Path: path, Err: syscall.EEXIST}
			}
			if !truth(a.q.Get("create")) && content == nil {
				return nil, fmt.Errorf("Subconscious topic '%s' does not exist", str(name))
			}
		}
		before := New("fingerprint", nil, "deletion", deletion())
		if content != nil {
			fingerprint, err := Fingerprint(path)
			if err != nil {
				return nil, stateStorage(err)
			}
			before.Set("fingerprint", fingerprint)
		}
		return before, nil
	}
	if before := obj(a.q.Get("before")); before != nil {
		current, err := read()
		if err != nil {
			return nil, err
		}
		if current == nil && before.Has("deletion") && before.Get("deletion") != deletion() && !(command == "delete" && deletion() == "deleted:"+str(before.Get("fingerprint"))) {
			return nil, errors.New("Subconscious topic changed while the operation was pending; current content was preserved")
		}
		if truth(a.q.Get("recovering")) {
			if command == "write" && current != nil && current == j.UTF8(str(a.q.Get("content"))) {
				return nil, stateStorage(storage.ConfirmPublication(path))
			}
			if command == "delete" && current == nil {
				if before.Get("fingerprint") == nil {
					return false, nil
				}
				files.Set(path, "deleted:"+str(before.Get("fingerprint")))
				return true, stateStorage(storage.ConfirmPublication(path))
			}
		}
		var fingerprint any
		if current != nil {
			fingerprint, err = Fingerprint(path)
			if err != nil {
				return nil, stateStorage(err)
			}
		}
		if fingerprint != before.Get("fingerprint") {
			return nil, errors.New("Subconscious topic changed while the operation was pending; current content was preserved")
		}
	}
	switch command {
	case "path":
		return path, nil
	case "list":
		entries, err := storage.ReadDirectory(root)
		if os.IsNotExist(err) {
			return []any{}, nil
		}
		if err != nil {
			return nil, stateStorage(err)
		}
		names := []string{}
		for _, entry := range entries {
			if entry.Type().IsRegular() && autonomyTopic(entry.Name()) {
				names = append(names, entry.Name())
				files.Set(filepath.Join(root, entry.Name()), true)
			}
		}
		for _, known := range files.Keys() {
			if filepath.Dir(known) == root && !strings.HasPrefix(str(files.Get(known)), "deleted:") && !slices.Contains(names, filepath.Base(known)) {
				return nil, stateStorage(errors.New("Subconscious topic is unavailable; restore the file before listing"))
			}
		}
		sort.Slice(names, func(i, k int) bool { return j.CompareUTF16(names[i], names[k]) })
		result := []any{}
		for _, name := range names {
			result = append(result, name)
		}
		return result, nil
	case "read":
		return read()
	case "write":
		if !truth(a.q.Get("create")) {
			value, err := read()
			if err != nil {
				return nil, stateStorage(err)
			}
			if value == nil {
				return nil, fmt.Errorf("Subconscious topic '%s' does not exist", str(name))
			}
		}
		published, err := storage.WriteFile(path, []byte(j.UTF8(str(a.q.Get("content")))), truth(a.q.Get("create")))
		a.retry = published
		if err == nil {
			err = a.directory(root)
		}
		if err == nil {
			files.Set(path, true)
		}
		return nil, stateStorage(err)
	case "delete":
		value, err := read()
		if err != nil || value == nil {
			return false, err
		}
		a.retry = true // An unlink may have succeeded before the parent flush failed.
		fingerprint, err := Fingerprint(path)
		if err != nil {
			return nil, stateStorage(err)
		}
		err = storage.RemoveRegular(path, storage.Remove, (*os.File).Sync)
		if err == nil {
			files.Set(path, "deleted:"+fingerprint)
		}
		return err == nil, stateStorage(err)
	}
	return nil, errors.New("Unknown autonomy topic operation")
}
