package playbooks

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// DefinitionDeleteStep retains the shared native deletion snapshot before
// publication. Canonical source invalidation belongs to this same owner/step,
// so a lost reply cannot forget an accepted delete or delete a newer file.
func (e *Engine) DefinitionDeleteStep(q, prepared *Object, recovering bool) *Object {
	e.definitionsMu.Lock()
	defer e.definitionsMu.Unlock()
	if q.Get("op") != "delete" && q.Get("op") != "deleteFile" {
		return reply(nil, errors.New("Expected a definition deletion"))
	}
	if prepared == nil {
		if _, err := e.definitionSource(q, true); err != nil {
			return reply(nil, err)
		}
		prepare := q.Copy()
		prepare.Set("prepareOnly", true)
		value, err := definitionRequest(prepare)
		if err != nil {
			return reply(nil, err)
		}
		plan := object(value)
		if plan.Get("root") == nil {
			return reply(plan.Get("value"), nil)
		}
		before, err := storage.PrepareDeletion(text(plan.Get("root")), text(plan.Get("path")))
		if err != nil {
			return reply(nil, err)
		}
		data, err := json.Marshal(before)
		if err != nil {
			return reply(nil, err)
		}
		state, err := j.Decode(data)
		if err != nil {
			return reply(nil, err)
		}
		plan.Set("before", state)
		if q.Get("op") == "delete" {
			plan.Set("retired", filepath.Base(definitionTemp(filepath.Join(text(plan.Get("root")), text(plan.Get("path"))))))
		}
		// A bundled file deletion first makes the canonical copied folder.
		// Retain that identity with the plan before publishing its deletion.
		copied := q.Copy()
		copied.Set("op", "copy")
		if err := e.rememberDefinitionSources(copied, nil); err != nil {
			return reply(nil, err)
		}
		return j.New("prepared", plan)
	}
	sourceRoot, _ := filepath.Abs(text(q.Get("userPlaybookDir")))
	knownSource := e.definitionKnown[sourceRoot] != nil
	source, err := e.definitionSource(q, false)
	if err != nil {
		return reply(nil, storageError("Definition deletion retained while its original storage recovers", err))
	}
	args := array(q.Get("args"))
	if len(args) == 0 || !validDefinitionSourceID(text(args[0])) {
		return reply(nil, errors.New("Original definition deletion is required"))
	}
	root, path := text(q.Get("userPlaybookDir")), text(args[0])
	if q.Get("op") == "deleteFile" {
		if len(args) < 2 || checkFilename(text(args[1])) != nil || protectedFile(text(args[1])) {
			return reply(nil, errors.New("Original definition file deletion is required"))
		}
		root, path = filepath.Join(root, path), text(args[1])
	}
	if prepared.Get("root") != root || prepared.Get("path") != path {
		return reply(nil, errors.New("Definition deletion belongs to its original path"))
	}
	var before storage.DeletionState
	if err := json.Unmarshal(j.Encode(prepared.Get("before")), &before); err != nil {
		return reply(nil, err)
	}
	if before.Source == nil || before.Root == "" {
		return reply(nil, errors.New("Original definition deletion identity is required"))
	}
	if q.Get("op") == "deleteFile" && recovering && knownSource && source != nil {
		if folder, known := source.Folders[text(args[0])]; !known || folder.ID != before.Root {
			// A later canonical folder replacement already retired the old file.
			return reply(prepared.Get("value"), nil)
		}
	}
	remove := storage.Unlink
	retired := ""
	moved := false
	if q.Get("op") == "delete" {
		name := text(prepared.Get("retired"))
		prefix := "." + path + ".tmp-"
		if filepath.Base(name) != name || !strings.HasPrefix(name, prefix) || len(name) == len(prefix) {
			return reply(nil, errors.New("Original definition deletion cleanup path is required"))
		}
		retired = filepath.Join(root, name)
		old, err := storage.SnapshotFile(retired)
		if err != nil {
			return reply(nil, storageError("Definition deletion cleanup is awaiting its original source", err))
		}
		if old != nil {
			if old.ID != before.Source.ID {
				return reply(nil, storageError("Definition deletion cleanup source changed", storage.ErrFilesChanged))
			}
			moved = true
		}
		remove = func(path string) error { return storage.Rename(path, retired) }
	}
	var publishError error
	if moved {
		info, err := storage.Stat(root)
		if err != nil {
			publishError = err
		} else if storage.FileID(info) != before.Root {
			publishError = storage.ErrFilesChanged
		}
	} else {
		publishError = storage.DeletePrepared(root, path, &before, recovering, remove)
	}
	if publishError != nil {
		if errors.Is(publishError, storage.ErrFilesChanged) {
			return reply(nil, publishError)
		}
		return reply(nil, storageError("Definition deletion retained while its original storage recovers", publishError))
	}
	current, err := storage.Lstat(filepath.Join(root, path))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return reply(nil, storageError("Accepted definition deletion is awaiting source repair", err))
	}
	newerFolder := false
	if q.Get("op") == "delete" && source != nil {
		folder, known := source.Folders[text(args[0])]
		newerFolder = known && folder.ID != before.Source.ID
	}
	if !newerFolder {
		observe := q.Copy()
		if err == nil && storage.FileID(current) != before.Source.ID {
			if q.Get("op") == "deleteFile" {
				observe.Set("op", "readFile") // Keep the newer file's positive guard.
			} else if current.IsDir() {
				if source != nil && source.Folders[text(args[0])].ID == before.Source.ID {
					if err := e.rememberDefinitionSources(q, prepared.Get("value")); err != nil {
						return reply(nil, storageError("Accepted definition deletion observation is pending", err))
					}
				}
				observe.Set("op", "copy") // Learn the replacement without removing it.
			}
		}
		if err := e.rememberDefinitionSources(observe, prepared.Get("value")); err != nil {
			return reply(nil, storageError("Accepted definition deletion is awaiting its source observation", err))
		}
	}

	if retired != "" {
		if err := storage.RemoveTree(retired); err != nil {
			return reply(nil, storageError("Accepted definition deletion cleanup is pending", err))
		}
	}
	return reply(prepared.Get("value"), nil)
}
