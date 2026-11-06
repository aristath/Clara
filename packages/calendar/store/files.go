package store

import (
	"errors"
	"fmt"
	outbox "github.com/aristath/go-automation-events"
	storage "github.com/aristath/go-storage"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type fileStore struct {
	known            map[float64]bool
	guard            func(bool) error
	root             string
	pending          []Object
	retryAt          float64
	recoveryWarnings []any
	index            Object
	refreshAt        float64
	now              func() float64
}

var shardPattern = regexp.MustCompile(`^\d{4,}$`)
var itemPattern = regexp.MustCompile(`^[1-9][0-9]*\.json$`)
var operationPattern = regexp.MustCompile(`^[a-f0-9-]{36}\.json$`)
var operationIDPattern = regexp.MustCompile(`^[a-f0-9-]{36}$`)
var outboxPattern = regexp.MustCompile(`^[a-f0-9]{64}\.json$`)

func outboxPath(id string) string { return outbox.Path(id) }

func (f *fileStore) has(path string) (bool, error) {
	full := filepath.Join(f.root, path)
	if err := realDirectory(filepath.Dir(full)); err != nil {
		return false, err
	}
	_, err := storage.Lstat(full)
	if os.IsNotExist(err) {
		return false, nil
	}
	return err == nil, err
}
func (f *fileStore) read(path string, validate func(Object) error) (Object, error) {
	return readJSON(filepath.Join(f.root, path), validate)
}
func (f *fileStore) write(path string, r Object, validate func(Object) error) (bool, error) {
	return writeRecord(filepath.Join(f.root, path), r, validate)
}
func (f *fileStore) initialize() error {
	for _, dir := range []string{"items", "operations", "outbox"} {
		if err := storage.MkdirAllDurable(filepath.Join(f.root, dir), 0700, syncFile); err != nil {
			return err
		}
	}
	if _, err := f.write("state.json", Object{"revision": float64(0), "nextId": float64(1)}, validateState); err != nil {
		return err
	}
	_, err := atomicWrite(filepath.Join(f.root, "initialized"), []byte("initialized\n"))
	return err
}
func (f *fileStore) ensure() (err error) {
	if f.guard != nil {
		if err = f.guard(false); err != nil {
			return err
		}
		defer func() {
			if err == nil {
				err = f.guard(true)
			}
		}()
	}

	if err := realDirectory(f.root); err != nil {
		return err
	}
	entries, err := storage.ReadDir(f.root)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if os.IsNotExist(err) || len(entries) == 0 {
		if err = f.initialize(); err != nil {
			return err
		}
	}
	guard, err := f.has("initialized")
	if err != nil {
		return err
	}
	if !guard {
		entries, err = storage.ReadDir(f.root)
		if err != nil {
			return err
		}
		allowed := map[string]bool{"items": true, "operations": true, "outbox": true, "state.json": true}
		empty := true
		for _, entry := range entries {
			if !allowed[entry.Name()] {
				empty = false
			}
		}
		if empty {
			for _, dir := range []string{"items", "operations", "outbox"} {
				path := filepath.Join(f.root, dir)
				if err := realDirectory(path); err != nil {
					return err
				}
				children, err := storage.ReadDir(path)
				if err != nil && !os.IsNotExist(err) {
					return err
				}
				if len(children) > 0 {
					empty = false
					break
				}
			}
		}
		if empty {
			exists, err := f.has("state.json")
			if err != nil {
				return err
			}
			if exists {
				state, err := f.read("state.json", validateState)
				if err != nil {
					return err
				}
				empty = state["revision"] == float64(0) && state["nextId"] == float64(1)
			}
			if empty {
				if err := f.initialize(); err != nil {
					return err
				}
			}
		}
	}
	info, err := storage.Lstat(filepath.Join(f.root, "initialized"))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if info == nil || !info.Mode().IsRegular() {
		return errors.New("Event initialization is incomplete; restore or finish it before use")
	}
	for _, dir := range []string{"items", "operations", "outbox"} {
		path := filepath.Join(f.root, dir)
		if err := realDirectory(path); err != nil {
			return err
		}
		info, err := storage.Lstat(path)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if info == nil || !info.IsDir() {
			return fmt.Errorf("Event directory unavailable: %s", dir)
		}
	}
	return storage.MkdirAllDurable(filepath.Join(f.root, "deleted"), 0700, syncFile)
}
func (f *fileStore) allocate() (float64, error) {
	if err := f.prepare(); err != nil {
		return 0, err
	}
	state, err := f.read("state.json", validateState)
	if err != nil {
		return 0, err
	}
	id := number(state["nextId"])
	if !positive(id + 1) {
		return 0, errors.New("Event ID counter exhausted")
	}
	state["revision"] = number(state["revision"]) + 1
	state["nextId"] = id + 1
	written, err := f.write("state.json", state, validateState)
	if err != nil {
		return 0, err
	}
	if !written {
		return 0, errors.New("Event ID reservation is incomplete; please retry")
	}
	return id, nil
}
func (f *fileStore) prepare() error {
	if err := f.recover(); err != nil {
		return err
	}
	if len(f.pending) > 0 || len(f.recoveryWarnings) > 0 {
		return errors.New("An event change is awaiting storage recovery; please retry")
	}
	return nil
}
func validateOperation(op Object) error {
	writes, wok := op["writes"].([]any)
	deletes, dok := op["deletes"].([]any)
	events, eok := op["events"].([]any)
	if op == nil || op["revision"] != float64(0) || !isString(op["id"]) || !operationIDPattern.MatchString(text(op["id"])) || !finite(op["createdAt"]) || !wok || !dok || !eok {
		return errors.New("Invalid pending event operation")
	}
	for _, id := range deletes {
		if !positive(id) {
			return errors.New("Invalid pending event operation")
		}
	}
	for _, r := range writes {
		if err := validateEvent(object(r)); err != nil {
			return err
		}
	}
	for _, r := range events {
		if err := validateOutbox(object(r)); err != nil {
			return err
		}
	}
	return nil
}
func (f *fileStore) setPending(op Object) {
	if f.known == nil {
		f.known = map[float64]bool{}
	}
	for _, value := range array(op["writes"]) {
		f.known[number(object(value)["id"])] = true
	}
	for _, id := range array(op["deletes"]) {
		delete(f.known, number(id))
	}

	for i, r := range f.pending {
		if r["id"] == op["id"] {
			f.pending[i] = op
			return
		}
	}
	f.pending = append(f.pending, op)
}
func (f *fileStore) commit(writes, deletes, events []any) error {
	if err := f.prepare(); err != nil {
		return err
	}
	op := Object{"revision": float64(0), "id": uuid(), "createdAt": f.now(), "writes": writes, "deletes": deletes, "events": events}
	if _, err := f.write("operations/"+text(op["id"])+".json", op, validateOperation); err != nil {
		return err
	}
	f.setPending(copyObject(op))
	f.index = nil
	return f.recover()
}
func (f *fileStore) recover() error {
	if err := f.ensure(); err != nil {
		return err
	}
	if f.now() < f.retryAt {
		return nil
	}
	f.recoveryWarnings = []any{}
	names, err := f.names("operations", func(w string) { f.recoveryWarnings = append(f.recoveryWarnings, w) })
	if err != nil {
		return err
	}
	for _, name := range names {
		op, err := f.read("operations/"+name, validateOperation)
		if err != nil || text(op["id"])+".json" != name {
			f.recoveryWarnings = append(f.recoveryWarnings, "Event operation "+name+" is unavailable; recovery will retry")
			continue
		}
		f.setPending(op)
	}
	for len(f.pending) > 0 {
		op := f.pending[0]
		if err := f.materialize(op); err != nil {
			fmt.Fprintln(os.Stderr, "Event operation is applied; storage recovery will retry:", err)
			f.retryAt = f.now() + 3000
			break
		}
		f.pending = f.pending[1:]
		f.index = nil
	}
	if len(f.recoveryWarnings) > 0 {
		f.retryAt = f.now() + 3000
	}
	return nil
}
func (f *fileStore) materialize(op Object) error {
	for _, v := range array(op["writes"]) {
		r := object(v)
		path, _ := eventPath(r["id"])
		var current Object
		if exists, err := f.has(path); err == nil && exists {
			current, _ = f.read(path, validateEvent)
		}
		if current == nil || number(current["revision"]) <= number(r["revision"]) {
			written, err := f.write(path, r, validateEvent)
			if err != nil {
				return err
			}
			if !written {
				return errors.New("Event record published; its final directory flush will retry")
			}
		}
	}
	for _, id := range array(op["deletes"]) {
		data, _ := jsonBytes(Object{"deletedAt": op["createdAt"]}, false)
		if _, err := atomicWrite(filepath.Join(f.root, fmt.Sprintf("deleted/%.0f.json", number(id))), data); err != nil {
			return err
		}
		path, _ := eventPath(id)
		if err := f.remove(path); err != nil {
			return err
		}
	}
	for _, v := range array(op["events"]) {
		event := object(v)
		path := outboxPath(text(object(event["event"])["id"]))
		exists, err := f.has(path)
		if err != nil {
			return err
		}
		if exists {
			old, err := f.read(path, validateOutbox)
			if err != nil {
				return err
			}
			if !reflect.DeepEqual(old["event"], event["event"]) {
				return errors.New("Event automation ID conflict")
			}
		} else {
			written, err := f.write(path, event, validateOutbox)
			if err != nil {
				return err
			}
			if !written {
				return errors.New("Event outbox primary publication will retry")
			}
		}
	}
	return f.remove("operations/" + text(op["id"]) + ".json")
}
func (f *fileStore) get(id any) (record Object, err error) {
	defer func() {
		if err == nil && record != nil {
			if f.known == nil {
				f.known = map[float64]bool{}
			}
			f.known[number(id)] = true
		}
		if err == nil && record == nil && f.known[number(id)] {
			err = errors.New("Known event record is temporarily unavailable; restore its files")
		}
	}()

	if err := f.recover(); err != nil {
		return nil, err
	}
	path, err := eventPath(id)
	if err != nil {
		return nil, err
	}
	for _, op := range f.pending {
		if contains(array(op["deletes"]), id) {
			return nil, nil
		}
		for _, v := range array(op["writes"]) {
			r := object(v)
			if reflect.DeepEqual(r["id"], id) {
				return copyObject(r), nil
			}
		}
	}
	exists, err := f.has(path)
	if err != nil {
		return nil, err
	}
	if !exists {
		if len(f.recoveryWarnings) > 0 {
			return nil, errors.New("Event absence cannot be confirmed until recovery completes")
		}
		return nil, nil
	}
	r, err := f.read(path, validateEvent)
	if err == nil && !reflect.DeepEqual(r["id"], id) {
		err = errors.New("Event filename does not match its ID")
	}
	return r, err
}
func (f *fileStore) deletedAt(id any) (any, error) {
	if _, err := eventPath(id); err != nil {
		return nil, err
	}
	path := fmt.Sprintf("deleted/%.0f.json", number(id))
	exists, err := f.has(path)
	if err != nil || !exists {
		return nil, err
	}
	r, err := f.read(path, func(r Object) error {
		if r == nil || !finite(r["deletedAt"]) {
			return errors.New("Invalid event deletion timestamp")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return r["deletedAt"], nil
}
func (f *fileStore) snapshot(strict bool) (Object, error) {
	if err := f.recover(); err != nil {
		return nil, err
	}
	if strict {
		f.index = nil
	}
	if f.index == nil || f.now() >= f.refreshAt {
		warnings := append([]any{}, f.recoveryWarnings...)
		warn := func(w string) { warnings = append(warnings, w) }
		ids := map[float64]bool{}
		for id := range f.known {
			ids[id] = true
		}
		shards, err := storage.ReadDir(filepath.Join(f.root, "items"))
		if err != nil {
			warn("Event inventory is temporarily unavailable")
		} else {
			for _, shard := range shards {
				scan := func() error {
					if !shardPattern.MatchString(shard.Name()) || !shard.IsDir() {
						return errors.New("Invalid event shard")
					}
					names, err := f.names("items/"+shard.Name(), warn)
					if err != nil {
						return err
					}
					for _, name := range names {
						id, _ := strconv.ParseFloat(strings.TrimSuffix(name, ".json"), 64)
						path, err := eventPath(id)
						if err != nil || path != "items/"+shard.Name()+"/"+name {
							return errors.New("Invalid event placement")
						}
						ids[id] = true
					}
					return nil
				}
				if scan() != nil {
					warn("Event folder " + shard.Name() + " is unavailable; its files are preserved")
				}
			}
		}
		for _, op := range f.pending {
			for _, v := range array(op["writes"]) {
				ids[number(object(v)["id"])] = true
			}
		}
		sorted := make([]float64, 0, len(ids))
		for id := range ids {
			sorted = append(sorted, id)
		}
		sort.Float64s(sorted)
		items := []any{}
		for _, id := range sorted {
			item, err := f.get(id)
			if err != nil {
				warn(fmt.Sprintf("Event %.0f is unavailable; its files are preserved", id))
			} else if item != nil {
				items = append(items, item)
			}
		}
		if len(f.pending) > 0 {
			warn("Event changes are awaiting storage publication")
		}
		f.index = Object{"items": items, "warnings": warnings}
		f.refreshAt = f.now() + 3000
	}
	if strict && len(array(f.index["warnings"])) > 0 {
		return nil, errors.New("Complete event snapshot unavailable; sync will retry")
	}
	return copyObject(f.index), nil
}
func (f *fileStore) outboxRecords(visit func(Object) error) error {
	if err := f.prepare(); err != nil {
		return err
	}
	names, err := f.names("outbox", func(w string) { fmt.Fprintln(os.Stderr, w) })
	if err != nil {
		return err
	}
	for _, name := range names {
		r, err := f.read("outbox/"+name, validateOutbox)
		if err == nil && outboxPath(text(object(r["event"])["id"])) != "outbox/"+name {
			err = errors.New("Event outbox identity mismatch")
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "Event outbox "+name+" unavailable; retrying on the next poll", err)
			continue
		}
		if err := visit(r); err != nil {
			return err
		}
	}
	return nil
}
func (f *fileStore) remove(path string) error {
	err := storage.RemoveRegular(filepath.Join(f.root, path), removeFile, syncFile)
	if errors.Is(err, storage.ErrNotRegular) {
		return errors.New("Event records must be regular files")
	}
	return err
}
func (f *fileStore) names(directory string, onError func(string)) ([]string, error) {
	full := filepath.Join(f.root, directory)
	if err := realDirectory(full); err != nil {
		return nil, err
	}
	entries, err := storage.ReadDir(full)
	if err != nil {
		return nil, err
	}
	pattern := itemPattern
	if directory == "operations" {
		pattern = operationPattern
	} else if directory == "outbox" {
		pattern = outboxPattern
	}
	names := []string{}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		if !pattern.MatchString(name) {
			onError("Invalid event filename in " + directory + "; preserved for recovery")
			continue
		}
		names = append(names, name)
	}
	return names, nil
}
