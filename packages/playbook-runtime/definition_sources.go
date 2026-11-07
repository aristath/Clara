package playbooks

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// These are positive source observations, not saved definition contents. The
// surviving host carries them across replacement of the canonical Go owner.
type DefinitionSources struct {
	Owner   string                       `json:"owner"`
	Version uint64                       `json:"version"`
	Roots   map[string]*definitionSource `json:"roots"`
}
type definitionSource struct {
	Directory *storage.DirectoryIdentity           `json:"directory,omitempty"`
	Folders   map[string]storage.DirectoryIdentity `json:"folders"`
	Files     map[string]bool                      `json:"files"`
}

func (e *Engine) DefinitionSources() *DefinitionSources {
	e.definitionsMu.Lock()
	defer e.definitionsMu.Unlock()
	return e.definitionSources()
}
func (e *Engine) definitionSources() *DefinitionSources {
	// Never expose maps while a concurrent editor is changing them.
	data, _ := json.Marshal(e.definitionKnown)
	var roots map[string]*definitionSource
	_ = json.Unmarshal(data, &roots)
	return &DefinitionSources{Owner: e.definitionOwner, Version: e.definitionRevision, Roots: roots}
}
func (e *Engine) ObserveDefinitionSources(value *Object) error {
	if value == nil {
		return nil
	}
	var incoming DefinitionSources
	if err := json.Unmarshal(j.Encode(value), &incoming); err != nil {
		return err
	}
	e.definitionsMu.Lock()
	defer e.definitionsMu.Unlock()
	if incoming.Owner == e.definitionOwner {
		return nil
	}
	for root, source := range incoming.Roots {
		if source == nil || source.Directory == nil || source.Directory.Path != root || source.Directory.ID == "" {
			return errors.New("Original copied playbook source is required")
		}
		for id, folder := range source.Folders {
			if !validDefinitionSourceID(id) || folder.Path != filepath.Join(root, id) || folder.ID == "" {
				return errors.New("Original copied playbook folder is required")
			}
		}
		for relative := range source.Files {
			parts := strings.Split(relative, "/")
			if len(parts) < 2 || !validDefinitionSourceID(parts[0]) || !filepath.IsLocal(relative) {
				return errors.New("Original copied playbook file is required")
			}
			for _, part := range parts {
				if part == "" || part == "." || part == ".." {
					return errors.New("Original copied playbook file is required")
				}
			}
		}
	}
	if e.definitionKnown == nil {
		e.definitionKnown = map[string]*definitionSource{}
	}
	for root, source := range incoming.Roots {
		if e.definitionKnown[root] == nil {
			e.definitionKnown[root] = source
			e.definitionRevision++
		}
	}
	return nil
}
func validDefinitionSourceID(id string) bool {
	return id != "" && id != "." && id != ".." && !strings.ContainsAny(id, "/\\\x00")
}

func (e *Engine) definitionSource(q *Object, check bool) (*definitionSource, error) {
	root, err := filepath.Abs(text(q.Get("userPlaybookDir")))
	if err != nil {
		return nil, err
	}
	source := e.definitionKnown[root]
	if source == nil {
		identity, err := storage.SnapshotDirectory(root)
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil // A never-created copied root can use bundled sources.
		}
		if err != nil {
			return nil, err
		}
		source = &definitionSource{Directory: identity, Folders: map[string]storage.DirectoryIdentity{}, Files: map[string]bool{}}
		if e.definitionKnown == nil {
			e.definitionKnown = map[string]*definitionSource{}
		}
		e.definitionKnown[root] = source
		e.definitionRevision++
	}
	if err := source.Directory.Check(); err != nil {
		return nil, err
	}
	if !check || q.Get("op") == "list" || q.Get("op") == "create" {
		return source, nil
	}
	args := array(q.Get("args"))
	id, name := "", ""
	if len(args) > 0 {
		id = text(args[0])
	}
	if len(args) > 1 {
		name = text(args[1])
	}
	op := text(q.Get("op"))
	for known, folder := range source.Folders {
		if known == id {
			if err := folder.Check(); err != nil {
				return nil, err
			}
		}
	}
	for relative := range source.Files {
		parts := strings.SplitN(relative, "/", 2)
		if parts[0] != id {
			continue
		}
		switch op {
		case "hash":
			if !definitionHashFile(parts[1]) {
				continue
			}
		case "readFile":
			if parts[1] != name {
				continue
			}
		case "readMeta":
			if parts[1] != "playbook.json" {
				continue
			}
		case "isFolder":
			if parts[1] != "playbook.js" {
				continue
			}
		case "copy", "delete", "writeFile", "createFile", "deleteFile", "updateMeta":
			// Canonical edits check their actual inputs and can repair files
			// independently. A missing sibling must not prevent that repair.
			continue
		}
		if _, err := storage.Stat(filepath.Join(root, relative)); err != nil {
			return nil, fmt.Errorf("Copied playbook source requires repair: %w", err)
		}
	}
	return source, nil
}

func (e *Engine) rememberDefinitionSources(q *Object, value any) error {
	source, err := e.definitionSource(q, false)
	if err != nil || source == nil {
		return err
	}
	before, _ := json.Marshal(source)
	changed := func() {
		after, _ := json.Marshal(source)
		if !bytes.Equal(before, after) {
			e.definitionRevision++
		}
	}
	defer changed()
	root := source.Directory.Path
	args := array(q.Get("args"))
	id, name := "", ""
	if len(args) > 0 {
		id = text(args[0])
	}
	if len(args) > 1 {
		name = text(args[1])
	}
	if q.Get("op") == "delete" {
		delete(source.Folders, id)
		for relative := range source.Files {
			if strings.HasPrefix(relative, id+"/") {
				delete(source.Files, relative)
			}
		}
		return nil
	}
	if q.Get("op") == "deleteFile" {
		delete(source.Files, id+"/"+name)
		return nil
	}
	ids := []string{}
	if q.Get("op") == "list" {
		for _, entry := range array(value) {
			p := object(entry)
			if p != nil && p.Get("playbookDir") == filepath.Join(root, text(p.Get("id"))) {
				ids = append(ids, text(p.Get("id")))
			}
		}
	} else if q.Get("op") == "create" {
		ids = append(ids, text(object(value).Get("id")))
	} else if validDefinitionSourceID(id) {
		ids = append(ids, id)
	}
	for _, id := range ids {
		if original, known := source.Folders[id]; known && q.Get("op") == "list" {
			if err := original.Check(); err != nil {
				continue // Keep the invalid entry's ORIGINAL identity for repair.
			}
		}
		directory := filepath.Join(root, id)
		identity, err := storage.SnapshotDirectory(directory)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		source.Folders[id] = *identity
		names := []string{"playbook.js", "playbook.json"}
		switch q.Get("op") {
		case "hash":
			names = nil // Only the files actually hashed below become observations.
		case "readFile", "writeFile", "createFile":
			names = []string{name}
		case "files", "copy", "create":
			files, err := storage.ReadDir(directory)
			if err != nil {
				return err
			}
			for _, file := range files {
				if file.Type().IsRegular() && editableFile(file.Name()) {
					names = append(names, file.Name())
				}
			}
		}
		for _, name := range names {
			if _, err := storage.Stat(filepath.Join(directory, name)); err == nil {
				source.Files[id+"/"+name] = true
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
	}
	return nil
}

// A missing known copy stays visible for repair instead of revealing a bundled
// definition or preventing healthy definitions from being used.
func (e *Engine) isolateDefinitionEntries(q *Object, value any) any {
	root, _ := filepath.Abs(text(q.Get("userPlaybookDir")))
	source := e.definitionKnown[root]
	if source == nil {
		return value
	}
	entries := array(value)
	positions := map[string]int{}
	for i, entry := range entries {
		positions[text(object(entry).Get("id"))] = i
	}
	for id := range source.Folders {
		check := q.Copy()
		check.Set("op", "files")
		check.Set("args", []any{id})
		if _, err := e.definitionSource(check, true); err != nil {
			entry := j.New("id", id, "name", id, "enabled", false, "schedule", nil, "steps", []any{}, "invalid", true, "storage", true, "error", err.Error(), "source", "user", "playbookDir", filepath.Join(root, id))
			if index, found := positions[id]; found {
				entries[index] = entry
			} else {
				entries = append(entries, entry)
			}
		}
	}
	return entries
}

// Hashing reads the same sources under the definition editor's mutex. Pure
// interpretation operations do not acquire this filesystem owner.
func (e *Engine) hashDefinition(q *Object) (any, error) {
	args := array(q.Get("args"))
	if len(args) == 0 || object(args[0]) == nil {
		return interpretationRequest(q)
	}
	dir := text(object(args[0]).Get("playbookDir"))
	root, id := filepath.Dir(dir), filepath.Base(dir)
	var source *Object
	if e.definitionKnown[root] != nil || root == text(q.Get("userPlaybookDir")) {
		source = j.New("userPlaybookDir", root, "op", "hash", "args", []any{id})
		if _, err := e.definitionSource(source, true); err != nil {
			return nil, err
		}
	}
	value, files, err := definitionContentHash(args[0])
	if err == nil && source != nil {
		err = e.rememberDefinitionSources(source, nil)
		if err == nil {
			known := e.definitionKnown[root]
			for _, value := range files {
				pair := array(value)
				path := id + "/" + text(pair[0])
				if !known.Files[path] {
					known.Files[path] = true
					e.definitionRevision++
				}
			}
		}
	}
	return value, err
}
