package playbooks

import (
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Core retains this Go-authored inventory across worker death. It is a guard
// against missing sources, never an alternative source of record contents.
func (f *Files) restoreInventory(snapshot *Object) error {
	if snapshot == nil {
		return storageError("Playbook inventory is required after reconnecting", nil)
	}
	var directory *storage.DirectoryIdentity
	if value := snapshot.Get("directory"); value != nil {
		o := object(value)
		if o == nil || text(o.Get("path")) != f.Root || text(o.Get("id")) == "" {
			return storageError("Invalid retained playbook directory identity", nil)
		}
		directory = &storage.DirectoryIdentity{Path: f.Root, ID: text(o.Get("id"))}
	}
	paths, ok := snapshot.Get("metadata").([]any)
	if !ok || directory == nil && len(paths) > 0 {
		return storageError("Invalid retained playbook inventory", nil)
	}
	known := map[string]bool{}
	for _, value := range paths {
		path, ok := value.(string)
		if !ok || !recordPath.MatchString(path) || !strings.HasSuffix(path, "/meta.json") {
			return storageError("Invalid retained playbook metadata path", nil)
		}
		known[path] = true
	}
	f.directory = directory
	f.knownMetadata = known
	return nil
}

func (f *Files) rememberMetadata(path string, present bool) {
	if f.knownMetadata[path] == present {
		return
	}
	if f.knownMetadata == nil {
		f.knownMetadata = map[string]bool{}
	}
	if present {
		f.knownMetadata[path] = true
	} else {
		delete(f.knownMetadata, path)
	}
	f.inventoryRevision++
	if f.metadataChanges == nil {
		f.metadataChanges = map[string]float64{}
	}
	f.metadataChanges[path] = f.inventoryRevision
}

func (f *Files) acknowledgeInventory(revision float64) {
	removed := false
	for path, changed := range f.metadataChanges {
		if changed <= revision {
			removed = removed || !f.knownMetadata[path]
			delete(f.metadataChanges, path)
		}
	}
	if removed {
		if err := f.cleanupExpired(); err != nil {
			f.deferExpirationCleanup(err)
		}
	}
}

// Unacknowledged deltas are repeated if a reply is lost. Changes made by the
// retry timer after an earlier reply remain pending until Core acknowledges them.
func (f *Files) inventoryChanges() *Object {
	var directory any
	if f.directory != nil {
		directory = j.New("path", f.directory.Path, "id", f.directory.ID)
	}
	paths := make([]string, 0, len(f.metadataChanges))
	for path := range f.metadataChanges {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	added, removed := []any{}, []any{}
	for _, path := range paths {
		if f.knownMetadata[path] {
			added = append(added, path)
		} else {
			removed = append(removed, path)
		}
	}
	return j.New("directory", directory, "revision", f.inventoryRevision, "added", added, "removed", removed)
}

func (f *Files) forgetMetadata(path string) {
	for known := range f.knownMetadata {
		if strings.HasPrefix(known, path+"/") {
			f.rememberMetadata(known, false)
		}
	}
	for broken := range f.broken {
		if strings.HasPrefix(broken, path+"/") {
			delete(f.broken, broken)
		}
	}
	for _, index := range []*Object{f.queueMeta, f.runMeta, f.activeQueue, f.activeRuns} {
		index.Del(path + "/meta.json")
	}
}

func (f *Files) readMetadata(relative string) (*Object, error) {
	record, err := records.Read(filepath.Join(f.Root, relative))
	if err != nil {
		return nil, err
	}
	meta := object(record.Get("value"))
	if err := f.index(relative, meta); err != nil {
		return nil, err
	}
	return meta, nil
}

func (f *Files) isolateMetadata(relative string, cause error) {
	if !f.broken[relative] {
		f.warn("Playbook record isolated: "+relative, cause)
	}
	f.broken[relative] = true
	f.retry()
}

func retentionError(err error) error {
	if err != nil && !isStorage(err) {
		return storageError("Playbook retention storage is unavailable", err)
	}
	return err
}

func (f *Files) deferExpirationCleanup(cause error) {
	if !f.expirationPending {
		f.warn("Playbook retention recovery will retry", cause)
	}
	f.expirationPending = true
	f.retry()
}

// Return verified intents so cleanup can reuse this inspection rather than
// enumerate and validate the retention directory a second time.
func (f *Files) reconcileExpirations() (names []string, err error) {
	defer func() { err = retentionError(err) }()
	entries, err := storage.ReadDirectory(filepath.Join(f.Root, "expired"))
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	for _, entry := range entries {
		if err := f.reconcileExpired(entry.Name()); err != nil {
			return nil, err
		}
		names = append(names, entry.Name())
	}
	return names, nil
}

func expirationSource(name string) string {
	parts := strings.SplitN(name, "-", 2)
	return parts[0] + "/" + parts[1][:2] + "/" + parts[1]
}

// The existing expired directory is the owner's retention intent. Keep it until
// Core acknowledges the inventory removal, so a lost reply can be reconciled
// after worker death without confusing intentional retention with missing work.
func (f *Files) reconcileExpired(name string) error {
	if !expirationName.MatchString(name) {
		return storageError("Invalid expired playbook record", nil)
	}
	if err := storage.RealDirectory(filepath.Join(f.Root, "expired", name)); err != nil {
		return err
	}
	path := expirationSource(name)
	present, err := storage.Exists(filepath.Join(f.Root, path))
	if err != nil {
		return err
	}
	if !present {
		f.forgetMetadata(path)
	}
	return nil
}

func (f *Files) expirationUnacknowledged(name string) bool {
	if !f.inventoryTransport {
		return false
	}
	prefix := expirationSource(name) + "/"
	for path := range f.metadataChanges {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}

func (f *Files) cleanupExpired() (err error) {
	defer func() { err = retentionError(err) }()
	if f.directory != nil {
		if err := f.directory.Check(); err != nil {
			return err
		}
	}
	names, err := f.reconcileExpirations()
	if err != nil {
		return err
	}
	for _, name := range names {
		if !f.expirationUnacknowledged(name) {
			if err := f.removeAll(filepath.Join(f.Root, "expired", name)); err != nil {
				return err
			}
		}
	}
	f.expirationPending = false
	return nil
}
