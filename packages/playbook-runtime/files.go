// Package playbooks owns Clara's folder definitions and durable execution records.
package playbooks

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
)

type Object = j.Object

func object(v any) *Object          { o, _ := v.(*Object); return o }
func array(v any) []any             { a, _ := v.([]any); return a }
func text(v any) string             { s, _ := v.(string); return s }
func number(v any) float64          { n, _ := v.(float64); return n }
func cloneObject(o *Object) *Object { return object(j.Clone(o)) }
func fallback(v, d any) any {
	if v == nil {
		return d
	}
	return v
}
func first(v any) any {
	if s, ok := v.(string); ok {
		s = strings.TrimFunc(s, func(r rune) bool {
			return strings.ContainsRune("\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff", r)
		})
		if s != "" {
			return s
		}
	}
	return nil
}
func includes(v string, list ...string) bool {
	for _, s := range list {
		if v == s {
			return true
		}
	}
	return false
}
func storageError(message string, cause error) error {
	return &records.Error{Message: message, Cause: cause}
}
func isStorage(err error) bool         { var e *records.Error; return errors.As(err, &e) }
func key(id string) string             { return records.Digest(id) }
func queuePath(id string) string       { k := key(id); return "queue/" + k[:2] + "/" + k }
func runPath(id string) string         { k := key(id); return "runs/" + k[:2] + "/" + k }
func stepPath(run, step string) string { return runPath(run) + "/steps/" + key(step) }
func eventPath(run string, at, id float64) string {
	return fmt.Sprintf("%s/events/%020.0f-%020.0f.json", runPath(run), at, id)
}

var recordPath = regexp.MustCompile(`^(queue|runs)/[a-f0-9]{2}/[a-f0-9]{64}/(meta|inputs|artifacts|last-output)\.json$|^runs/[a-f0-9]{2}/[a-f0-9]{64}/steps/[a-f0-9]{64}/(meta|artifacts|output)\.json$|^runs/[a-f0-9]{2}/[a-f0-9]{64}/events/\d{20}-\d{20}\.json$`)
var identityPath = regexp.MustCompile(`^(queue|runs)/[a-f0-9]{2}/[a-f0-9]{64}/meta\.json$`)
var hexID = regexp.MustCompile(`^[a-f0-9]{64}$`)
var shardID = regexp.MustCompile(`^[a-f0-9]{2}$`)
var pendingID = regexp.MustCompile(`^[a-f0-9-]+\.json$`)
var expirationPath = regexp.MustCompile(`^(queue|runs)/[a-f0-9]{2}/[a-f0-9]{64}$`)
var expirationName = regexp.MustCompile(`^(queue|runs)-[a-f0-9]{64}$`)

type pendingSave struct{ error }
type pendingBefore struct{ error }

type Files struct {
	Root                                        string
	ready, ownsLock, loaded, prepared           bool
	staging                                     *Object
	pending                                     *Object
	queueMeta, runMeta, activeQueue, activeRuns *Object
	broken                                      map[string]bool
	deferred                                    map[string]*Object
	retry                                       func()
	publish                                     func(string, string) error
	removeAll                                   func(string) error
}

func newFiles(root string, retry func()) *Files {
	return &Files{Root: root, pending: j.New(), queueMeta: j.New(), runMeta: j.New(), activeQueue: j.New(), activeRuns: j.New(), broken: map[string]bool{}, deferred: map[string]*Object{}, retry: retry, publish: os.Rename, removeAll: os.RemoveAll}
}
func exists(path string) bool { _, err := os.Stat(path); return err == nil }
func names(path string) ([]string, error) {
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, entry := range entries {
		out = append(out, entry.Name())
	}
	return out, nil
}
func processIdentity(pid int) string {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err == nil {
		parts := strings.SplitN(string(data), ") ", 2)
		if len(parts) == 2 {
			fields := strings.Fields(parts[1])
			if len(fields) > 19 {
				return fmt.Sprintf("%d:%s", pid, fields[19])
			}
		}
	}
	return strconv.Itoa(pid)
}
func (f *Files) rawWrite(path string, data []byte, exclusive bool) error {
	publish := f.publish
	if exclusive {
		publish = func(from, to string) error {
			if err := os.Link(from, to); err != nil {
				return err
			}
			return os.Remove(from)
		}
	}
	_, err := storage.AtomicWrite(path, data, publish, func(file *os.File) error { return file.Sync() })
	return err
}
func (f *Files) writeRecord(path string, value *Object) error {
	_, err := records.WriteWith(path, value, f.publish, func(file *os.File) error { return file.Sync() })
	return err
}
func (f *Files) lock() error {
	if f.ownsLock {
		return nil
	}
	path := filepath.Join(f.Root, "writer.json")
	if exists(path) {
		value, err := records.ReadJSON(path)
		if err != nil {
			return err
		}
		owner := object(value)
		if owner == nil {
			return errors.New("Invalid writer ownership")
		}
		pid := int(number(owner.Get("pid")))
		if pid < 1 || float64(pid) != number(owner.Get("pid")) || text(owner.Get("identity")) == "" {
			return storageError("Playbook writer ownership is unavailable", nil)
		}
		err = syscall.Kill(pid, 0)
		live := err == nil
		if err != nil && !errors.Is(err, syscall.ESRCH) {
			return err
		}
		if live && processIdentity(pid) == text(owner.Get("identity")) {
			return storageError("Playbook runtime already has a writer; stop the other Core process", nil)
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	if err := f.rawWrite(path, j.Encode(j.New("pid", os.Getpid(), "identity", processIdentity(os.Getpid()))), true); err != nil {
		return err
	}
	f.ownsLock = true
	return nil
}
func allocation(value any) (*Object, error) {
	state := object(value)
	if state == nil {
		return nil, storageError("Invalid playbook allocation state", nil)
	}
	for _, field := range []string{"nextOrder", "nextEventId", "nextRevision"} {
		n, ok := state.Get(field).(float64)
		if !ok || n < 1 || n > 9007199254740991 || n != float64(int64(n)) {
			return nil, storageError("Invalid playbook allocation state", nil)
		}
	}
	return state, nil
}
func parseOperation(value any) (*Object, error) {
	op := object(value)
	if op == nil {
		return nil, storageError("Invalid pending playbook operation", nil)
	}
	revision, ok := op.Get("revision").(float64)
	writes := object(op.Get("writes"))
	if !ok || revision != float64(int64(revision)) || revision > 9007199254740991 || writes == nil || len(writes.Keys()) == 0 {
		return nil, storageError("Invalid pending playbook operation", nil)
	}
	for _, path := range writes.Keys() {
		if !recordPath.MatchString(path) {
			return nil, storageError("Invalid pending playbook operation", nil)
		}
		record, err := records.Parse(writes.Get(path))
		if err != nil {
			return nil, err
		}
		if number(record.Get("revision")) != revision {
			return nil, storageError("Invalid pending playbook version", nil)
		}
	}
	return op, nil
}
func (f *Files) ensure() error {
	err := f.ensureStorage()
	if err != nil && !isStorage(err) {
		return storageError("Playbook storage initialization unavailable", err)
	}
	return err
}
func (f *Files) ensureStorage() error {
	if f.ready {
		return nil
	}
	if err := storage.RealDirectory(f.Root); err != nil {
		return err
	}
	entries, err := names(f.Root)
	fresh := errors.Is(err, os.ErrNotExist) || err == nil && len(entries) == 0
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(f.Root, 0700); err != nil {
		return err
	}
	if err := f.lock(); err != nil {
		return err
	}
	initialize := func() error {
		for _, dir := range []string{"queue", "runs", "pending"} {
			if err := os.MkdirAll(filepath.Join(f.Root, dir), 0700); err != nil {
				return err
			}
		}
		path := filepath.Join(f.Root, "state.json")
		if !exists(path) {
			if err := f.writeRecord(path, records.Envelope(j.New("nextOrder", 1, "nextEventId", 1, "nextRevision", 1), 0)); err != nil {
				return err
			}
		}
		return nil
	}
	if fresh {
		if err := initialize(); err != nil {
			return err
		}
		if err := f.rawWrite(filepath.Join(f.Root, "initialized"), []byte("initialized\n"), false); err != nil {
			return err
		}
	}
	if !exists(filepath.Join(f.Root, "initialized")) {
		empty := true
		for _, dir := range []string{"queue", "runs", "pending"} {
			n, e := names(filepath.Join(f.Root, dir))
			if e != nil && !errors.Is(e, os.ErrNotExist) {
				return e
			}
			if len(n) > 0 {
				empty = false
			}
		}
		all, e := names(f.Root)
		if e != nil {
			return e
		}
		for _, n := range all {
			if !includes(n, "writer.json", "state.json", "queue", "runs", "pending") && !strings.HasSuffix(n, ".tmp") {
				empty = false
			}
		}
		if empty {
			if err := initialize(); err != nil {
				return err
			}
			record, e := records.Read(filepath.Join(f.Root, "state.json"))
			if e != nil {
				return e
			}
			state, e := allocation(record.Get("value"))
			if e != nil {
				return e
			}
			if number(state.Get("nextOrder")) == 1 && number(state.Get("nextEventId")) == 1 && number(state.Get("nextRevision")) == 1 {
				if err := f.rawWrite(filepath.Join(f.Root, "initialized"), []byte("initialized\n"), false); err != nil {
					return err
				}
			}
		}
	}
	if !exists(filepath.Join(f.Root, "initialized")) {
		return storageError("Playbook runtime initialization is incomplete", nil)
	}
	for _, dir := range []string{"queue", "runs", "pending"} {
		path := filepath.Join(f.Root, dir)
		if err := storage.RealDirectory(path); err != nil {
			return err
		}
		info, e := os.Lstat(path)
		if e != nil || !info.IsDir() {
			return storageError("Playbook "+dir+" inventory is missing", e)
		}
	}
	state, e := records.Read(filepath.Join(f.Root, "state.json"))
	if e != nil {
		return e
	}
	if _, e = allocation(state.Get("value")); e != nil {
		return e
	}
	f.ready = true
	pending, e := names(filepath.Join(f.Root, "pending"))
	if e != nil {
		return e
	}
	for _, name := range pending {
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		if !pendingID.MatchString(name) {
			return storageError("Unknown pending playbook operation", nil)
		}
		if f.pending.Has(name) {
			continue
		}
		record, e := records.Read(filepath.Join(f.Root, "pending", name))
		var op *Object
		if e == nil {
			op, e = parseOperation(record.Get("value"))
		}
		if e == nil {
			f.pending.Set(name, op)
			e = f.apply(name, op)
		}
		if e != nil {
			f.broken["pending/"+name] = true
			f.warn("Playbook operation recovery deferred", e)
			f.retry()
		}
	}
	return nil
}
func (f *Files) warn(message string, err error) { fmt.Fprintln(os.Stderr, message+":", err) }
func (f *Files) apply(name string, op *Object) error {
	writes := object(op.Get("writes"))
	for _, relative := range writes.Keys() {
		record := object(writes.Get(relative))
		path := filepath.Join(f.Root, relative)
		current, _ := records.Read(path)
		if current != nil && number(current.Get("revision")) > number(record.Get("revision")) {
			continue
		}
		if current != nil && current.Get("revision") == record.Get("revision") && current.Get("checksum") != record.Get("checksum") {
			return storageError("Conflicting playbook transaction", nil)
		}
		if err := f.writeRecord(path, record); err != nil {
			return err
		}
		if err := f.index(relative, record.Get("value")); err != nil {
			return err
		}
	}
	if err := os.Remove(filepath.Join(f.Root, "pending", name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f.pending.Del(name)
	delete(f.broken, "pending/"+name)
	return nil
}
func (f *Files) recoverUnknown() {
	for path := range f.broken {
		if !strings.HasPrefix(path, "pending/") {
			continue
		}
		name := strings.TrimPrefix(path, "pending/")
		record, e := records.Read(filepath.Join(f.Root, path))
		if e != nil {
			continue
		}
		op, e := parseOperation(record.Get("value"))
		if e != nil {
			continue
		}
		f.pending.Set(name, op)
		_ = f.apply(name, op)
	}
}
func (f *Files) ambiguous() bool {
	for path := range f.broken {
		if strings.HasPrefix(path, "pending/") && !f.pending.Has(strings.TrimPrefix(path, "pending/")) {
			return true
		}
	}
	return false
}
func (f *Files) retryNow() {
	// Node's retry timer could not interrupt a synchronous callback transaction.
	// Preserve that boundary while the native owner has its own timer goroutine.
	if f.staging != nil || f.prepared {
		return
	}
	if err := f.ensure(); err != nil {
		return
	}
	f.recoverUnknown()
	f.retryDeferred()
	for _, name := range f.pending.Keys() {
		op := object(f.pending.Get(name))
		_ = f.publishPending(name, op)
	}
	f.loaded = false
	_ = f.load()
}
func (f *Files) hasRetry() bool {
	return len(f.pending.Keys()) > 0 || len(f.broken) > 0 || len(f.deferred) > 0
}
func (f *Files) deferRecovery(kind, id string, now float64) {
	path := runPath(id)
	if kind == "work" {
		path = queuePath(id)
	}
	f.deferred[path] = j.New("kind", kind, "id", id, "now", now)
	f.retry()
}
func (f *Files) checkDeferred(work *Object) error {
	id := text(work.Get("id"))
	if work.Get("kind") == "work" {
		value, err := f.getWork(id)
		if err == nil && value == nil {
			return storageError("Deferred playbook work is unavailable: "+id, nil)
		}
		return err
	}
	value, err := f.read(runPath(id)+"/meta.json", true)
	if err != nil {
		return err
	}
	meta := object(value)
	if meta == nil {
		return storageError("Deferred playbook run is unavailable: "+id, nil)
	}
	if _, err := f.run(meta); err != nil {
		return err
	}
	if _, err := f.listSteps(id); err != nil {
		return err
	}
	_, err = f.recoverRun(id, number(work.Get("now")))
	return err
}
func (f *Files) retryDeferred() {
	for path, work := range f.deferred {
		if f.checkDeferred(work) == nil {
			delete(f.deferred, path)
		}
	}
}
func (f *Files) deferredSnapshot() []any {
	paths := make([]string, 0, len(f.deferred))
	for path := range f.deferred {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	result := []any{}
	for _, path := range paths {
		result = append(result, j.Clone(f.deferred[path]))
	}
	return result
}
func (f *Files) restoreDeferred(values []any) error {
	if len(values) == 0 {
		return nil
	}
	if err := f.ensure(); err != nil {
		return err
	}
	for _, value := range values {
		work := object(value)
		f.deferRecovery(text(work.Get("kind")), text(work.Get("id")), number(work.Get("now")))
	}
	// Recheck current records, so a stale mirror cannot redo completed recovery.
	f.retryDeferred()
	return nil
}

// Restore unresolved publications before any new admission on a replacement owner.
// Complete records acknowledge an old publication without blocking healthy work.
func (f *Files) adoptRetained(values []any) ([]any, error) {
	completed := []any{}
	if len(values) == 0 {
		return completed, nil
	}
	if err := f.ensure(); err != nil {
		return nil, err
	}
	for _, value := range values {
		prepared := object(value)
		name := text(prepared.Get("name"))
		if !pendingID.MatchString(name) {
			return nil, storageError("Invalid retained playbook operation", nil)
		}
		op, err := parseOperation(prepared.Get("operation"))
		if err != nil {
			return nil, err
		}
		if f.pending.Has(name) {
			continue
		}
		complete := true
		writes := object(op.Get("writes"))
		for _, path := range writes.Keys() {
			intended := object(writes.Get(path))
			current, err := records.Read(filepath.Join(f.Root, path))
			if err != nil || number(current.Get("revision")) < number(intended.Get("revision")) {
				complete = false
				break
			}
			if current.Get("revision") == intended.Get("revision") && current.Get("checksum") != intended.Get("checksum") {
				// Keep the known affected records blocked; unrelated reads can continue.
				complete = false
				break
			}
		}
		if complete {
			completed = append(completed, name)
		} else {
			f.pending.Set(name, op)
			f.retry()
		}
	}
	return completed, nil
}
func (f *Files) index(path string, value any) error {
	if !identityPath.MatchString(path) {
		return nil
	}
	meta := object(value)
	if meta == nil {
		return storageError("Invalid playbook metadata", nil)
	}
	id, ok := meta.Get("id").(string)
	_, created := meta.Get("createdAt").(float64)
	_, updated := meta.Get("updatedAt").(float64)
	_, status := meta.Get("status").(string)
	if !ok || strings.Split(path, "/")[2] != key(id) || !created || !updated || !status {
		return storageError("Invalid playbook metadata", nil)
	}
	all, active := f.runMeta, f.activeRuns
	if strings.HasPrefix(path, "queue/") {
		all, active = f.queueMeta, f.activeQueue
	}
	snapshot := cloneObject(meta)
	all.Set(path, snapshot)
	if includes(text(meta.Get("status")), "queued", "claimed", "running", "waiting") {
		active.Set(path, snapshot)
	} else {
		active.Del(path)
	}
	delete(f.broken, path)
	return nil
}
func (f *Files) load() error {
	if err := f.ensure(); err != nil {
		return err
	}
	if f.loaded {
		return nil
	}
	for _, kind := range []string{"queue", "runs"} {
		shards, err := names(filepath.Join(f.Root, kind))
		if err != nil {
			return err
		}
		for _, shard := range shards {
			if !shardID.MatchString(shard) {
				return storageError("Invalid playbook inventory shard", nil)
			}
			base := filepath.Join(f.Root, kind, shard)
			if err := storage.RealDirectory(base); err != nil {
				return err
			}
			ids, err := names(base)
			if err != nil {
				return err
			}
			for _, id := range ids {
				if !hexID.MatchString(id) || !strings.HasPrefix(id, shard) {
					return storageError("Invalid playbook inventory entry", nil)
				}
				relative := kind + "/" + shard + "/" + id + "/meta.json"
				record, e := records.Read(filepath.Join(f.Root, relative))
				if e == nil {
					e = f.index(relative, record.Get("value"))
				}
				if e != nil {
					f.broken[relative] = true
					f.warn("Playbook record isolated: "+relative, e)
					f.retry()
				}
			}
		}
	}
	f.loaded = true
	return nil
}
func (f *Files) metadata(kind string, active bool) ([]any, error) {
	if err := f.load(); err != nil {
		return nil, err
	}
	source := f.runMeta
	if kind == "queue" {
		source = f.queueMeta
	}
	if active {
		source = f.activeRuns
		if kind == "queue" {
			source = f.activeQueue
		}
	}
	values := source
	if f.staging != nil {
		values = source.Copy()
		for _, path := range f.staging.Keys() {
			if strings.HasPrefix(path, kind+"/") && strings.HasSuffix(path, "/meta.json") && !strings.Contains(path, "/steps/") {
				value := f.staging.Get(path)
				if !active || includes(text(object(value).Get("status")), "queued", "claimed", "running", "waiting") {
					values.Set(path, value)
				} else {
					values.Del(path)
				}
			}
		}
	}
	return j.Clone(values.Values()).([]any), nil
}
func (f *Files) admission() error {
	if err := f.load(); err != nil {
		return err
	}
	if len(f.broken) > 0 || len(f.pending.Keys()) > 0 {
		return storageError("Some playbook identities are unavailable; new admission will be retried after recovery", nil)
	}
	return nil
}
func (f *Files) blocked(path string) bool {
	if f.deferred[path] != nil {
		return true
	}
	for relative := range f.broken {
		if strings.HasPrefix(relative, path+"/") {
			return true
		}
	}
	for _, v := range f.pending.Values() {
		for _, relative := range object(object(v).Get("writes")).Keys() {
			if strings.HasPrefix(relative, path+"/") {
				return true
			}
		}
	}
	return false
}
func (f *Files) read(relative string, optional bool) (any, error) {
	if !recordPath.MatchString(relative) {
		return nil, storageError("Invalid playbook record path", nil)
	}
	if err := f.ensure(); err != nil {
		return nil, err
	}
	if f.staging.Has(relative) {
		return j.Clone(f.staging.Get(relative)), nil
	}
	path := filepath.Join(f.Root, relative)
	_, statError := os.Lstat(path)
	if statError != nil && !errors.Is(statError, os.ErrNotExist) {
		return nil, storageError("File record unavailable: "+path, statError)
	}
	if optional && errors.Is(statError, os.ErrNotExist) {
		parent := filepath.Dir(path)
		if strings.HasSuffix(relative, "/meta.json") && exists(parent) {
			entries, err := names(parent)
			if err != nil {
				return nil, err
			}
			for _, name := range entries {
				if !strings.Contains(relative, "/steps/") || strings.HasPrefix(name, "artifacts.json") {
					return nil, storageError("Existing playbook metadata is missing: "+relative, nil)
				}
			}
		}
		return nil, nil
	}
	record, err := records.Read(path)
	if err != nil {
		return nil, err
	}
	return record.Get("value"), nil
}
func (f *Files) write(path string, value any) error {
	if !recordPath.MatchString(path) {
		return errors.New("Invalid playbook record path")
	}
	if f.staging == nil {
		return errors.New("Playbook writes require a transaction")
	}
	f.staging.Set(path, j.Clone(value))
	return nil
}
func (f *Files) allocate(field string) (float64, error) {
	if err := f.ensure(); err != nil {
		return 0, err
	}
	record, err := records.Read(filepath.Join(f.Root, "state.json"))
	if err != nil {
		return 0, err
	}
	state, err := allocation(record.Get("value"))
	if err != nil {
		return 0, err
	}
	value := number(state.Get(field))
	state.Set(field, value+1)
	revision := number(state.Get("nextRevision"))
	state.Set("nextRevision", revision+1)
	if err := f.writeRecord(filepath.Join(f.Root, "state.json"), records.Envelope(state, revision)); err != nil {
		return 0, storageError("Playbook allocation save unavailable", err)
	}
	return value, nil
}
func (f *Files) begin() error {
	if err := f.ensure(); err != nil {
		return err
	}
	if f.staging != nil {
		return errors.New("Playbook transaction already active")
	}
	if f.prepared {
		return storageError("Playbook save is awaiting publication", nil)
	}
	f.staging = j.New()
	return nil
}
func (f *Files) prepare(id string) (*Object, error) {
	writes := f.staging
	f.staging = nil
	if writes == nil {
		return nil, errors.New("No playbook transaction")
	}
	if len(writes.Keys()) == 0 {
		return nil, nil
	}
	for _, v := range f.pending.Values() {
		for _, path := range object(object(v).Get("writes")).Keys() {
			if writes.Has(path) {
				return nil, &pendingBefore{storageError("An earlier playbook save is pending", nil)}
			}
		}
	}
	revision, err := f.allocate("nextRevision")
	if err != nil {
		return nil, err
	}
	envelopes := j.New()
	for _, path := range writes.Keys() {
		envelopes.Set(path, records.Envelope(writes.Get(path), revision))
	}
	f.prepared = true
	return j.New("name", id+".json", "operation", j.New("revision", revision, "writes", envelopes)), nil
}
func (f *Files) commit(prepared *Object) error {
	if prepared == nil {
		return nil
	}
	// A retained publication can reach a restarted worker. Reclaim/verify its
	// writer and replay existing journals before publishing any retained bytes.
	if err := f.ensure(); err != nil {
		return err
	}
	name := text(prepared.Get("name"))
	if !pendingID.MatchString(name) {
		return errors.New("Invalid pending playbook operation")
	}
	op, err := parseOperation(prepared.Get("operation"))
	if err != nil {
		return err
	}
	f.pending.Set(name, op)
	f.prepared = false
	if err := f.publishPending(name, op); err != nil {
		f.retry()
		return &pendingSave{storageError("Playbook save pending; execution is paused until it is durable", err)}
	}
	return nil
}
func (f *Files) publishPending(name string, op *Object) error {
	if err := f.writeRecord(filepath.Join(f.Root, "pending", name), records.Envelope(op, number(op.Get("revision")))); err != nil {
		return err
	}
	return f.apply(name, op)
}
func (f *Files) flush() error {
	for _, name := range f.pending.Keys() {
		op := object(f.pending.Get(name))
		if err := f.commit(j.New("name", name, "operation", op)); err != nil {
			return err
		}
	}
	return nil
}
func (f *Files) atomic(id string, fn func() (any, error)) (any, error) {
	if f.staging != nil {
		return fn()
	}
	if err := f.begin(); err != nil {
		return nil, err
	}
	value, err := fn()
	if err != nil {
		f.staging = nil
		return nil, err
	}
	op, err := f.prepare(id)
	if err != nil {
		return nil, err
	}
	if err := f.commit(op); err != nil {
		return nil, err
	}
	return value, nil
}
func (f *Files) directories(relative string) ([]string, error) {
	if err := f.ensure(); err != nil {
		return nil, err
	}
	path := filepath.Join(f.Root, relative)
	if err := storage.RealDirectory(path); err != nil {
		return nil, err
	}
	entries, err := names(path)
	if errors.Is(err, os.ErrNotExist) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	for _, name := range entries {
		if !hexID.MatchString(name) {
			return nil, storageError("Invalid playbook step directory", nil)
		}
		if err := storage.RealDirectory(filepath.Join(path, name)); err != nil {
			return nil, err
		}
	}
	return entries, nil
}
func (f *Files) entries(relative string) ([]string, error) {
	if err := f.ensure(); err != nil {
		return nil, err
	}
	path := filepath.Join(f.Root, relative)
	if err := storage.RealDirectory(path); err != nil {
		return nil, err
	}
	entries, err := names(path)
	if errors.Is(err, os.ErrNotExist) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, name := range entries {
		if strings.HasSuffix(name, ".json") {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out, nil
}
func (f *Files) removeCompleted(paths []string) error {
	if err := f.admission(); err != nil {
		return err
	}
	if f.staging != nil || len(f.deferred) > 0 {
		return storageError("Playbook saves are still pending", nil)
	}
	trash := filepath.Join(f.Root, "expired")
	if err := storage.RealDirectory(trash); err != nil {
		return err
	}
	if err := os.MkdirAll(trash, 0700); err != nil {
		return err
	}
	old, err := names(trash)
	if err != nil {
		return err
	}
	for _, name := range old {
		if !expirationName.MatchString(name) {
			return storageError("Invalid expired playbook record", nil)
		}
		path := filepath.Join(trash, name)
		if err := storage.RealDirectory(path); err != nil {
			return err
		}
		if err := f.removeAll(path); err != nil {
			return err
		}
	}
	for _, path := range paths {
		if !expirationPath.MatchString(path) {
			return storageError("Invalid playbook expiration path", nil)
		}
		source := filepath.Join(f.Root, path)
		if err := storage.RealDirectory(source); err != nil {
			return err
		}
		parts := strings.Split(path, "/")
		target := filepath.Join(trash, parts[0]+"-"+parts[2])
		if err := f.publish(source, target); err != nil {
			return err
		}
		meta := path + "/meta.json"
		for _, index := range []*Object{f.queueMeta, f.runMeta, f.activeQueue, f.activeRuns} {
			index.Del(meta)
		}
		for _, dir := range []string{filepath.Dir(source), trash} {
			if err := storage.FlushDirectory(dir, func(file *os.File) error { return file.Sync() }); err != nil {
				return err
			}
		}
		if err := f.removeAll(target); err != nil {
			return err
		}
	}
	return nil
}
func (f *Files) close() error {
	f.ready = false
	f.loaded = false
	f.staging = nil
	f.prepared = false
	if f.ownsLock {
		if err := os.Remove(filepath.Join(f.Root, "writer.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		f.ownsLock = false
	}
	return nil
}

var retryDelay = 3 * time.Second
