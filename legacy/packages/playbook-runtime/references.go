package playbooks

import (
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

// pendingReferences covers committed metadata and additional staged references.
// Missing known identities or metadata in an existing record directory cannot
// turn unfinished work into an authoritative empty cleanup snapshot.
func (f *Files) pendingReferences() ([]any, error) {
	if f.directory != nil {
		if err := f.directory.Check(); err != nil {
			return nil, storageError("Playbook reference source is unavailable", err)
		}
	}
	exists, err := storage.Exists(f.Root)
	if err != nil {
		return nil, err
	}
	if !exists {
		if f.ready || f.loaded || len(f.pending.Keys()) > 0 {
			return nil, storageError("Playbook storage disappeared; pending references are unavailable", nil)
		}
		return []any{}, nil
	}
	loaded := f.loaded
	loadedMetadata, err := f.loadMetadata()
	if err != nil {
		return nil, err
	}
	// A cold load already inspected retention; a cached inventory still needs
	// reconciliation before it can release references removed by retention.
	if loaded {
		if _, err := f.reconcileExpirations(); err != nil {
			f.deferExpirationCleanup(err)
		}
	}
	values := map[string]*Object{}
	seen := map[string]bool{}
	read := func(relative string) error {
		meta := loadedMetadata[relative]
		if meta == nil {
			var err error
			meta, err = f.readMetadata(relative)
			if err != nil {
				return err
			}
		}
		seen[relative] = true
		if includes(text(meta.Get("status")), "queued", "claimed", "running", "waiting") {
			values[relative] = meta
		}
		return nil
	}
	var walk func(string) error
	walk = func(relative string) error {
		entries, err := storage.ReadDirectory(filepath.Join(f.Root, relative))
		if err != nil {
			return err
		}
		expected := filepath.Join(relative, "meta.json")
		if recordPath.MatchString(expected) {
			// Reuse a cold-load read only while its required file is still listed.
			if !slices.ContainsFunc(entries, func(entry os.DirEntry) bool {
				return entry.Name() == "meta.json" && entry.Type().IsRegular()
			}) {
				delete(loadedMetadata, expected)
			}
			if err = read(expected); err != nil {
				return err
			}
		}
		for _, entry := range entries {
			next := filepath.Join(relative, entry.Name())
			if entry.Type()&os.ModeSymlink != 0 {
				return storageError("Cannot establish playbook references through a symlink: "+next, nil)
			}
			if entry.IsDir() {
				if err = walk(next); err != nil {
					return err
				}
			} else if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), "meta.json") && !seen[next] {
				if err = read(next); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for _, kind := range []string{"queue", "runs"} {
		if err = walk(kind); err != nil {
			return nil, err
		}
	}
	// A vanished record directory is absent from ReadDir, but its committed
	// identity remains known until the owner's retention operation removes it.
	for relative := range f.knownMetadata {
		if !seen[relative] {
			delete(loadedMetadata, relative)
			if err = read(relative); err != nil {
				return nil, err
			}
		}
	}
	if len(f.broken) > 0 || len(f.pending.Keys()) > 0 || len(f.deferred) > 0 {
		return nil, storageError("Pending playbook references are unavailable; retry after recovery", nil)
	}
	paths := make([]string, 0, len(values))
	for path := range values {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	out := []any{}
	reference := func(path string, meta *Object) error {
		var value any
		var err error
		switch {
		case strings.HasPrefix(path, "queue/"):
			value, err = f.work(meta)
		case strings.Contains(path, "/steps/"):
			artifacts, failure := f.read(filepath.Dir(path)+"/artifacts.json", false)
			value, err = meta.Copy().Merge(object(artifacts)), failure
			if err == nil {
				parent, failure := f.getRun(text(meta.Get("runId")))
				if failure != nil {
					return failure
				}
				if parent == nil {
					return storageError("Pending playbook step has no readable parent", nil)
				}
				for _, field := range []string{"id", "playbookId", "runAsUserId"} {
					object(value).Set(field, object(parent).Get(field))
				}
			}
		default:
			value, err = f.run(meta)
		}
		if err != nil {
			return err
		}
		out = append(out, j.Clone(value))
		return nil
	}
	for _, path := range paths {
		if err := reference(path, values[path]); err != nil {
			return nil, err
		}
	}
	// Staging can acquire new references, but cannot release canonical protection
	// until publication succeeds. Rollback therefore leaves cleanup guards intact.
	for _, relative := range f.staging.Keys() {
		if recordPath.MatchString(relative) && strings.HasSuffix(relative, "/meta.json") {
			meta := object(f.staging.Get(relative))
			if includes(text(meta.Get("status")), "queued", "claimed", "running", "waiting") {
				if err := reference(relative, meta); err != nil {
					return nil, err
				}
			}
		}
	}
	return out, nil
}
