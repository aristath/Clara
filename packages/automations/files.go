package automations

import (
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	records "github.com/aristath/go-storage/records"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var recordWrite = records.Write
var collections = []string{"rules", "runs", "events", "effects"}
var recordPathPattern = regexp.MustCompile(`^(rules|runs|events|effects)/[a-f0-9]{2}/[a-f0-9]{2}/[a-f0-9]{64}/(meta|body)\.json$`)
var shardPattern = regexp.MustCompile(`^[a-f0-9]{2}$`)
var hashPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var pendingNamePattern = regexp.MustCompile(`^[a-f0-9-]+\.json$`)

type storageFailure struct {
	message string
	cause   error
}

func (e *storageFailure) Error() string   { return e.message }
func (e *storageFailure) Unwrap() error   { return e.cause }
func unavailable(s string, e error) error { return &storageFailure{s, e} }

type operation struct {
	revision float64
	writes   *Object
}
type fileStore struct {
	root                  string
	engine                *Engine
	ready, owned, indexed bool
	established           bool
	closed, prepared      bool
	activeOrder           map[string][]string
	changed               *Object
	settled               map[string]bool
	index, active         map[string]map[string]*Object
	order                 map[string][]string
	eventRuns             map[string]string
	blockedEvents         map[string]float64
	broken                map[string]bool
	pending               map[string]*operation
	stage                 *Object
	timer                 *time.Timer
}

func newFiles(root string, e *Engine) *fileStore {
	return &fileStore{root: root, engine: e, index: map[string]map[string]*Object{}, active: map[string]map[string]*Object{}, order: map[string][]string{}, activeOrder: map[string][]string{}, changed: newObject(), settled: map[string]bool{}, eventRuns: map[string]string{}, blockedEvents: map[string]float64{}, broken: map[string]bool{}, pending: map[string]*operation{}}
}
func relativeRecord(kind, id string) string {
	hash := records.Digest(id)
	return kind + "/" + hash[:2] + "/" + hash[2:4] + "/" + hash
}
func exists(path string) bool { _, err := storage.Lstat(path); return err == nil }

func (f *fileStore) lock() error {
	if f.owned {
		return nil
	}
	owned, err := storage.ClaimWriter(filepath.Join(f.root, "writer.json"), (*os.File).Sync)
	if owned {
		f.owned = true
	}
	if errors.Is(err, storage.ErrWriterUnavailable) {
		return unavailable("Automation writer ownership is ambiguous", err)
	}
	if errors.Is(err, storage.ErrWriterLive) {
		return unavailable("Automation storage already has a live writer", err)
	}
	return err
}

func readNames(path string) ([]string, error) {
	entries, e := storage.ReadDir(path)
	if e != nil {
		return nil, e
	}
	r := []string{}
	for _, entry := range entries {
		r = append(r, entry.Name())
	}
	return r, nil
}
func (f *fileStore) ensure() (err error) {
	if err := f.engine.guards.Check(f.root); err != nil {
		return unavailable("Established automation storage is unavailable", err)
	}
	if f.ready || f.established {
		info, err := storage.Lstat(filepath.Join(f.root, "initialized"))
		if err != nil || !info.Mode().IsRegular() {
			return unavailable("Established automation storage is unavailable", err)
		}
		if f.ready {
			return nil
		}
	}
	defer func() {
		if err != nil {
			f.retry()
			var sf *storageFailure
			if !errors.As(err, &sf) {
				err = unavailable("Automation storage unavailable", err)
			}
		}
	}()
	if err = storage.RealDirectory(f.root); err != nil {
		return
	}
	if err = storage.MkdirAllDurable(f.root, 0700, (*os.File).Sync); err != nil {
		return
	}
	if err = f.lock(); err != nil {
		return
	}
	guard := filepath.Join(f.root, "initialized")
	if !exists(guard) {
		names, e := readNames(f.root)
		if e != nil {
			return e
		}
		allowed := map[string]bool{"pending": true, "writer.json": true, "state.json": true}
		for _, kind := range collections {
			allowed[kind] = true
		}
		for _, name := range names {
			if !allowed[name] && !strings.HasSuffix(name, ".tmp") {
				return unavailable("Automation initialization is incomplete", nil)
			}
		}
		for _, kind := range append(append([]string{}, collections...), "pending") {
			path := filepath.Join(f.root, kind)
			if exists(path) {
				names, e := readNames(path)
				if e != nil {
					return e
				}
				if len(names) > 0 {
					return unavailable("Automation initialization is incomplete", nil)
				}
			}
			if e = storage.MkdirAllDurable(path, 0700, (*os.File).Sync); e != nil {
				return e
			}
		}
		state := filepath.Join(f.root, "state.json")
		if !exists(state) {
			if e = recordWrite(state, records.Envelope(newObject("nextRevision", 1), 0)); e != nil {
				return e
			}
		}
		initial, e := records.Read(state)
		if e != nil {
			return e
		}
		if num(initial.Get("revision")) != 0 || obj(initial.Get("value")) == nil || obj(initial.Get("value")).Get("nextRevision") != float64(1) {
			return unavailable("Ambiguous automation initialization", nil)
		}
		if _, e = storage.AtomicWrite(guard, []byte("initialized\n"), storage.Rename, func(file *os.File) error { return file.Sync() }); e != nil {
			return e
		}
	}
	info, e := storage.Lstat(guard)
	if e != nil {
		return e
	}
	if !info.Mode().IsRegular() {
		return unavailable("Invalid automation initialization guard", nil)
	}
	b, e := storage.ReadFile(guard)
	if e != nil {
		return e
	}
	if string(b) != "initialized\n" {
		return unavailable("Invalid automation initialization guard", nil)
	}
	for _, kind := range append(append([]string{}, collections...), "pending") {
		path := filepath.Join(f.root, kind)
		if e = storage.RealDirectory(path); e != nil {
			return e
		}
		info, e := storage.Lstat(path)
		if e != nil || !info.IsDir() {
			return unavailable("Automation "+kind+" inventory is missing", e)
		}
	}
	state, e := records.Read(filepath.Join(f.root, "state.json"))
	if e != nil {
		return e
	}
	value := obj(state.Get("value"))
	if value == nil || !safe(value.Get("nextRevision")) || num(value.Get("nextRevision")) < 1 {
		return unavailable("Automation allocation is unavailable", nil)
	}
	if err = f.engine.guards.Remember(f.root, append(collections, "pending")...); err != nil {
		return err
	}
	f.ready = true
	f.established = true
	return f.recover()
}
func (f *fileStore) retry() {
	if f.timer != nil || f.engine == nil || f.closed {
		return
	}
	f.timer = time.AfterFunc(3*time.Second, func() {
		f.engine.mu.Lock()
		defer f.engine.mu.Unlock()
		f.timer = nil
		if f.closed {
			return
		}
		if f.stage != nil || f.prepared {
			f.retry()
			return
		}
		if e := f.ensure(); e == nil {
			_ = f.recover()
			f.indexed = false
			_ = f.load()
		}
		if len(f.pending) > 0 || len(f.broken) > 0 || !f.ready {
			f.retry()
		}
	})
}
func parseOperation(v any) (*operation, error) {
	o := obj(v)
	if o == nil || !safe(o.Get("revision")) || num(o.Get("revision")) < 1 || obj(o.Get("writes")) == nil || len(obj(o.Get("writes")).Keys()) == 0 {
		return nil, unavailable("Invalid automation recovery operation", nil)
	}
	writes := obj(o.Get("writes"))
	for _, path := range writes.Keys() {
		if !recordPathPattern.MatchString(path) {
			return nil, unavailable("Invalid automation recovery operation", nil)
		}
		record, e := records.Parse(writes.Get(path))
		if e != nil || num(record.Get("revision")) != num(o.Get("revision")) {
			return nil, unavailable("Invalid automation operation revision", e)
		}
	}
	return &operation{num(o.Get("revision")), writes}, nil
}
func (f *fileStore) recover() error {
	names, e := readNames(filepath.Join(f.root, "pending"))
	if e != nil {
		return e
	}
	for _, name := range names {
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		if !pendingNamePattern.MatchString(name) {
			return unavailable("Unknown automation recovery entry", nil)
		}
		record, err := records.Read(filepath.Join(f.root, "pending", name))
		var op *operation
		if err == nil {
			op, err = parseOperation(record.Get("value"))
		}
		if err == nil {
			f.pending[name] = op
			err = f.apply(name, op)
		}
		if err != nil {
			f.broken["pending/"+name] = true
			fmt.Fprintln(os.Stderr, "Automation recovery deferred", name, err)
			f.retry()
		}
	}
	for name, op := range f.pending {
		if err := recordWrite(filepath.Join(f.root, "pending", name), records.Envelope(newObject("revision", op.revision, "writes", op.writes), op.revision)); err == nil {
			_ = f.apply(name, op)
		}
	}
	return nil
}
func (f *fileStore) indexOne(path string, v any) error {
	if !strings.HasSuffix(path, "/meta.json") {
		return nil
	}
	meta := obj(v)
	kind := strings.Split(path, "/")[0]
	if meta == nil || text(meta.Get("id")) == "" || path != relativeRecord(kind, text(meta.Get("id")))+"/meta.json" {
		return unavailable("Invalid automation metadata identity", nil)
	}
	id := text(meta.Get("id"))
	if f.engine.known[f.root] == nil {
		f.engine.known[f.root] = map[string]bool{}
	}
	f.engine.known[f.root][path] = true
	if f.index[kind] == nil {
		f.index[kind] = map[string]*Object{}
		f.active[kind] = map[string]*Object{}
	}
	all, active := f.index[kind], f.active[kind]
	if kind == "runs" {
		if old := all[id]; old != nil {
			delete(f.eventRuns, string(j.Encode([]any{old.Get("ruleId"), old.Get("triggerEventId")})))
		}
		if meta.Get("_deleted") != true {
			f.eventRuns[string(j.Encode([]any{meta.Get("ruleId"), meta.Get("triggerEventId")}))] = id
		}
	}
	if meta.Get("_deleted") == true {
		f.activeOrder[kind] = withoutKey(f.activeOrder[kind], id)
		delete(all, id)
		delete(active, id)
		for i, key := range f.order[kind] {
			if key == id {
				f.order[kind] = append(f.order[kind][:i], f.order[kind][i+1:]...)
				break
			}
		}
	} else {
		if all[id] == nil {
			f.order[kind] = append(f.order[kind], id)
		}
		all[id] = obj(clone(meta))
		if activeMeta(kind, meta) {
			if active[id] == nil {
				f.activeOrder[kind] = append(f.activeOrder[kind], id)
			}
			// Cached records are replaced on update; metadata readers get copies.
			active[id] = all[id]
		} else {
			f.activeOrder[kind] = withoutKey(f.activeOrder[kind], id)
			delete(active, id)
		}
	}
	delete(f.broken, path)
	return nil
}
func activeMeta(kind string, m *Object) bool {
	switch kind {
	case "runs":
		return m.Get("completedAt") == nil
	case "events":
		return m.Get("deliveredAt") == nil
	case "rules":
		return m.Get("archivedAt") == nil && m.Get("enabled") == true
	default:
		return true
	}
}
func (f *fileStore) load() error {
	if e := f.ensure(); e != nil {
		return e
	}
	if f.indexed {
		return nil
	}
	for _, kind := range collections {
		firsts, e := readNames(filepath.Join(f.root, kind))
		if e != nil {
			return e
		}
		for _, first := range firsts {
			if !shardPattern.MatchString(first) {
				return unavailable("Invalid automation shard", nil)
			}
			path := filepath.Join(f.root, kind, first)
			if e = storage.RealDirectory(path); e != nil {
				return e
			}
			seconds, e := readNames(path)
			if e != nil {
				return e
			}
			for _, second := range seconds {
				if !shardPattern.MatchString(second) {
					return unavailable("Invalid automation shard", nil)
				}
				path := filepath.Join(path, second)
				if e = storage.RealDirectory(path); e != nil {
					return e
				}
				hashes, e := readNames(path)
				if e != nil {
					return e
				}
				for _, hash := range hashes {
					if !hashPattern.MatchString(hash) || !strings.HasPrefix(hash, first+second) {
						return unavailable("Invalid automation inventory", nil)
					}
					relative := kind + "/" + first + "/" + second + "/" + hash + "/meta.json"
					record, err := records.Read(filepath.Join(f.root, relative))
					if err == nil {
						err = f.indexOne(relative, record.Get("value"))
					}
					if err != nil {
						f.broken[relative] = true
						fmt.Fprintln(os.Stderr, "Automation record isolated", relative, err)
						f.retry()
					}
				}
			}
		}
	}
	// A missing previously observed record is not an empty collection. Retain
	// its identity and isolate it until the original files become available.
	for path := range f.engine.known[f.root] {
		if _, err := records.Read(filepath.Join(f.root, path)); err != nil {
			f.broken[path] = true
			f.retry()
		}
	}
	f.indexed = true
	return nil
}
func (f *fileStore) metadata(kind string, active bool) ([]*Object, error) {
	if e := f.load(); e != nil {
		return nil, e
	}
	if err := f.collection(kind); err != nil {
		return nil, err
	}
	source := f.index[kind]
	keys := f.order[kind]
	if active {
		source = f.active[kind]
		keys = f.activeOrder[kind]
	}
	values := source
	staged := f.stage.Keys()
	if len(staged) > 0 {
		values = map[string]*Object{}
		keys = append([]string{}, keys...)
		for id, v := range source {
			values[id] = v
		}
	}
	for _, path := range staged {
		if strings.HasPrefix(path, kind+"/") && strings.HasSuffix(path, "/meta.json") {
			meta := obj(f.stage.Get(path))
			id := text(meta.Get("id"))
			if meta.Get("_deleted") == true || (active && !activeMeta(kind, meta)) {
				delete(values, id)
			} else {
				if values[id] == nil {
					found := false
					for _, key := range keys {
						if key == id {
							found = true
							break
						}
					}
					if !found {
						keys = append(keys, id)
					}
				}
				values[id] = meta
			}
		}
	}
	out := []*Object{}
	for _, id := range keys {
		if value := values[id]; value != nil {
			out = append(out, obj(clone(value)))
		}
	}
	return out, nil
}
func (f *fileStore) assertAvailable() error {
	if e := f.load(); e != nil {
		return e
	}
	if len(f.broken) > 0 || len(f.pending) > 0 {
		return unavailable("Automation identities are unavailable; admission will retry", nil)
	}
	return nil
}

// An incomplete inventory cannot establish that no rule matches an event.
// Unrelated unfinished event receipts must not prevent healthy rules running.
func (f *fileStore) completeInventory(kind string) error {
	if err := f.load(); err != nil {
		return err
	}
	for path := range f.broken {
		if strings.HasPrefix(path, kind+"/") || (strings.HasPrefix(path, "pending/") && f.pending[strings.TrimPrefix(path, "pending/")] == nil) {
			return unavailable("Automation "+kind+" inventory is incomplete; retry shortly", nil)
		}
	}
	for _, op := range f.pending {
		for _, path := range op.writes.Keys() {
			if strings.HasPrefix(path, kind+"/") {
				return unavailable("Automation "+kind+" inventory has an unfinished save; retry shortly", nil)
			}
		}
	}
	return nil
}
func (f *fileStore) read(kind, id string) (*Object, error) {
	if e := f.ensure(); e != nil {
		return nil, e
	}
	if err := f.collection(kind); err != nil {
		return nil, err
	}
	path := relativeRecord(kind, id) + "/meta.json"
	if f.stage == nil {
		for _, op := range f.pending {
			if op.writes.Has(path) {
				return nil, unavailable("Automation record has an unfinished save; retry shortly", nil)
			}
		}
	}
	var meta *Object
	if f.stage.Has(path) {
		meta = obj(f.stage.Get(path))
	} else {
		absolute := filepath.Join(f.root, path)
		record, e := records.Read(absolute)
		if e != nil {
			if errors.Is(e, os.ErrNotExist) {
				if f.engine.known[f.root][path] || f.index[kind][id] != nil || exists(filepath.Dir(absolute)) {
					return nil, unavailable("Existing automation metadata is missing", e)
				}
				return nil, nil
			}
			return nil, e
		}
		meta = obj(record.Get("value"))
	}
	if meta == nil || meta.Get("id") != id {
		return nil, unavailable("Automation identity mismatch", nil)
	}
	if meta.Get("_deleted") == true {
		return nil, nil
	}
	value := meta.Without("_bodyKeys")
	keys := arr(meta.Get("_bodyKeys"))
	if len(keys) > 0 {
		path := relativeRecord(kind, id) + "/body.json"
		var body *Object
		if f.stage.Has(path) {
			body = obj(f.stage.Get(path))
		} else {
			record, e := records.Read(filepath.Join(f.root, path))
			if e != nil {
				return nil, e
			}
			body = obj(record.Get("value"))
		}
		if body == nil {
			return nil, unavailable("Automation payload is missing", nil)
		}
		for _, key := range keys {
			if !body.Has(text(key)) {
				return nil, unavailable("Automation payload is missing", nil)
			}
		}
		value.Merge(body)
	}
	return obj(clone(value)), nil
}

func (f *fileStore) collection(kind string) error {
	info, err := storage.Lstat(filepath.Join(f.root, kind))
	if err != nil || !info.IsDir() {
		return unavailable("Automation "+kind+" inventory is unavailable", err)
	}
	return nil
}
func (f *fileStore) put(kind, id string, value *Object, separate []any) error {
	if f.stage == nil {
		_, e := f.atomic(func() (any, error) { return nil, f.put(kind, id, value, separate) })
		return e
	}
	meta := value.Copy()
	meta.Set("id", id)
	body := newObject()
	for _, v := range separate {
		k := text(v)
		if meta.Has(k) {
			body.Set(k, meta.Get(k))
		}
		meta.Del(k)
	}
	if len(separate) > 0 {
		meta.Set("_bodyKeys", separate)
		f.stage.Set(relativeRecord(kind, id)+"/body.json", body)
	}
	f.stage.Set(relativeRecord(kind, id)+"/meta.json", meta)
	return nil
}
func (f *fileStore) remove(kind, id string) error {
	_, e := f.atomic(func() (any, error) {
		f.stage.Set(relativeRecord(kind, id)+"/body.json", nil)
		f.stage.Set(relativeRecord(kind, id)+"/meta.json", newObject("id", id, "_deleted", true))
		return nil, nil
	})
	return e
}
func (f *fileStore) apply(name string, op *operation) error {
	changed := map[string]bool{}
	for _, path := range op.writes.Keys() {
		record := obj(op.writes.Get(path))
		current, _ := records.Read(filepath.Join(f.root, path))
		if current != nil && num(current.Get("revision")) > num(record.Get("revision")) {
			continue
		}
		if current != nil && current.Get("revision") == record.Get("revision") && current.Get("checksum") != record.Get("checksum") {
			return unavailable("Conflicting automation journal revisions", nil)
		}
		if e := recordWrite(filepath.Join(f.root, path), record); e != nil {
			return e
		}
		if e := f.indexOne(path, record.Get("value")); e != nil {
			return e
		}
		changed[strings.Split(path, "/")[0]] = true
	}
	if e := storage.Remove(filepath.Join(f.root, "pending", name)); e != nil && !errors.Is(e, os.ErrNotExist) {
		return e
	}
	delete(f.pending, name)
	delete(f.broken, "pending/"+name)
	f.settled[name] = true
	for kind := range changed {
		f.changed.Set(kind, true)
	}
	return nil
}
func (f *fileStore) atomic(fn func() (any, error)) (any, error) {
	if e := f.ensure(); e != nil {
		return nil, e
	}
	if f.stage != nil {
		return fn()
	}
	f.stage = newObject()
	result, e := fn()
	writes := f.stage
	f.stage = nil
	if e != nil {
		return nil, e
	}
	return f.commit(writes, result)
}
func (f *fileStore) prepare(writes *Object) (*Object, error) {
	if len(writes.Keys()) == 0 {
		return nil, nil
	}
	for _, op := range f.pending {
		for _, path := range op.writes.Keys() {
			if writes.Has(path) {
				return nil, unavailable("automation_restage", nil)
			}
		}
	}
	statePath := filepath.Join(f.root, "state.json")
	state, e := records.Read(statePath)
	if e != nil {
		return nil, e
	}
	allocation := obj(state.Get("value"))
	revision := num(allocation.Get("nextRevision"))
	allocation.Set("nextRevision", revision+1)
	if e = recordWrite(statePath, records.Envelope(allocation, revision)); e != nil {
		return nil, unavailable("Automation allocation save unavailable", e)
	}
	envelopes := newObject()
	for _, path := range writes.Keys() {
		envelopes.Set(path, records.Envelope(writes.Get(path), revision))
	}
	f.prepared = true
	return newObject("name", uuid()+".json", "operation", newObject("revision", revision, "writes", envelopes)), nil
}
func (f *fileStore) publishPrepared(prepared *Object) error {
	if prepared == nil {
		return nil
	}
	if e := f.ensure(); e != nil {
		return e
	}
	name := text(prepared.Get("name"))
	if !pendingNamePattern.MatchString(name) {
		return unavailable("Invalid automation recovery operation", nil)
	}
	op, e := parseOperation(prepared.Get("operation"))
	if e != nil {
		return e
	}
	f.pending[name] = op
	f.prepared = false
	if e = recordWrite(filepath.Join(f.root, "pending", name), records.Envelope(newObject("revision", op.revision, "writes", op.writes), op.revision)); e == nil {
		e = f.apply(name, op)
	}
	if e != nil {
		f.retry()
		return unavailable("Automation save is pending; recovery will retry", e)
	}
	return nil
}
func (f *fileStore) commit(writes *Object, result any) (any, error) {
	prepared, e := f.prepare(writes)
	if e != nil {
		if e.Error() == "automation_restage" {
			return nil, unavailable("Automation save is pending; recovery will retry", nil)
		}
		return nil, e
	}
	if e = f.publishPrepared(prepared); e != nil {
		return nil, unavailable("Automation save is pending; recovery will retry", e)
	}
	return result, nil
}
func (f *fileStore) close() error {
	f.closed = true
	f.prepared = false
	if f.timer != nil {
		f.timer.Stop()
		f.timer = nil
	}
	if f.owned {
		// Releasing this writer needs its original root, not healthy child
		// collections. A pending-directory outage must still allow shutdown.
		for _, identity := range f.engine.guards[f.root] {
			if identity.Path == f.root {
				if err := identity.Check(); err != nil {
					return unavailable("Automation writer release requires its original storage", err)
				}
			}
		}
		if err := storage.Remove(filepath.Join(f.root, "writer.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return unavailable("Automation writer release unavailable", err)
		}
		f.owned = false
	}
	f.ready = false
	f.indexed = false
	f.index = map[string]map[string]*Object{}
	f.active = map[string]map[string]*Object{}
	f.order = map[string][]string{}
	f.activeOrder = map[string][]string{}
	f.eventRuns = map[string]string{}
	return nil
}
func objects(rows []*Object) []any {
	out := make([]any, len(rows))
	for i, row := range rows {
		out[i] = row
	}
	return out
}

func withoutKey(keys []string, key string) []string {
	for i, k := range keys {
		if k == key {
			return append(keys[:i], keys[i+1:]...)
		}
	}
	return keys
}

// The adapter still owns these publications if a worker dies before its journal
// reaches disk. Restore their admission guards before processing another request.
func (f *fileStore) adoptRetained(values []any) error {
	if len(values) == 0 {
		return nil
	}
	if err := f.ensure(); err != nil {
		return err
	}
	for _, value := range values {
		prepared := obj(value)
		name := text(prepared.Get("name"))
		if !pendingNamePattern.MatchString(name) {
			return unavailable("Invalid automation recovery operation", nil)
		}
		op, err := parseOperation(prepared.Get("operation"))
		if err != nil {
			return err
		}
		if f.pending[name] != nil {
			continue
		}
		complete := true
		for _, path := range op.writes.Keys() {
			intended := obj(op.writes.Get(path))
			current, err := records.Read(filepath.Join(f.root, path))
			if err != nil || num(current.Get("revision")) < op.revision {
				complete = false
				break
			}
			if num(current.Get("revision")) == op.revision && current.Get("checksum") != intended.Get("checksum") {
				complete = false
				break
			}
		}
		if !complete {
			f.pending[name] = op
			f.retry()
		} else {
			f.settled[name] = true
		}
	}
	return nil
}
