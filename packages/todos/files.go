package todos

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
	known                    map[float64]bool
	guard                    func(bool) error
	root                     string
	pending                  []Object
	recovering, initializing bool
	retryAt                  float64
	now                      func() float64
}

var yearPattern = regexp.MustCompile(`^\d{4}$`)
var taskPattern = regexp.MustCompile(`^[1-9][0-9]*\.json$`)
var operationPattern = regexp.MustCompile(`^[0-9a-f-]{36}\.json$`)
var outboxPattern = regexp.MustCompile(`^[0-9a-f]{64}\.json$`)

func outboxPath(id string) string { return outbox.Path(id) }

func (f *fileStore) has(path string) (bool, error) {
	_, err := storage.Lstat(filepath.Join(f.root, path))
	if os.IsNotExist(err) {
		return false, nil
	}
	return err == nil, err
}
func (f *fileStore) read(path string, validate func(Object) error) (Object, error) {
	return readRecord(filepath.Join(f.root, path), validate)
}
func (f *fileStore) write(path string, r Object, validate func(Object) error) (bool, error) {
	return writeRecord(filepath.Join(f.root, path), r, validate)
}
func (f *fileStore) ensure() (err error) {
	if f.guard != nil {
		if err = f.guard(false); err != nil {
			return fmt.Errorf("Todo directory unavailable: %w", err)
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
	fresh := os.IsNotExist(err) || err == nil && len(entries) == 0
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	f.initializing = f.initializing || fresh
	guard, err := f.has("initialized")
	if err != nil {
		return err
	}
	dirs := []string{"active", "archived", "operations", "outbox"}
	if !f.initializing && !guard {
		allowed := map[string]bool{"active": true, "archived": true, "operations": true, "outbox": true, "state.json": true}
		empty := true
		for _, entry := range entries {
			if !allowed[entry.Name()] {
				empty = false
			}
		}
		// Like Array.every, stop inspecting directories once a previous condition fails.
		if empty {
			for _, dir := range dirs {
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
			if !exists {
				f.initializing = true
			} else {
				state, err := f.read("state.json", validateState)
				if err != nil {
					return err
				}
				f.initializing = number(state["revision"]) == 0 && number(state["nextId"]) == 1 && number(state["sortHighWater"]) == 0
			}
		}
	}
	if f.initializing {
		for _, dir := range dirs {
			path := filepath.Join(f.root, dir)
			if err := realDirectory(path); err != nil {
				return err
			}
			if err := storage.MkdirAllDurable(path, 0700, syncFile); err != nil {
				return err
			}
		}
		exists, err := f.has("state.json")
		if err != nil {
			return err
		}
		if !exists {
			if _, err := f.write("state.json", Object{"revision": float64(0), "nextId": float64(1), "sortHighWater": float64(0)}, validateState); err != nil {
				return err
			}
		}
		if _, err := atomicWrite(filepath.Join(f.root, "initialized"), []byte("initialized\n")); err != nil {
			return err
		}
		f.initializing = false
	}
	info, err := storage.Lstat(filepath.Join(f.root, "initialized"))
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if info == nil || !info.Mode().IsRegular() {
		return errors.New("Todo initialization is incomplete; restore or finish it before use")
	}
	for _, dir := range dirs {
		path := filepath.Join(f.root, dir)
		if err := realDirectory(path); err != nil {
			return err
		}
		info, err := storage.Lstat(path)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if info == nil || !info.IsDir() {
			return fmt.Errorf("Todo directory unavailable: %s", dir)
		}
	}
	return nil
}
func (f *fileStore) allocation() (Object, error) {
	if err := f.ensure(); err != nil {
		return nil, err
	}
	return f.read("state.json", validateState)
}
func (f *fileStore) allocate(count int, high *float64) ([]any, error) {
	if err := f.prepare(); err != nil {
		return nil, err
	}
	state, err := f.read("state.json", validateState)
	if err != nil {
		return nil, err
	}
	ids := []any{}
	for i := 0; i < count; i++ {
		ids = append(ids, number(state["nextId"])+float64(i))
	}
	state["revision"] = number(state["revision"]) + 1
	state["nextId"] = number(state["nextId"]) + float64(count)
	if high != nil {
		state["sortHighWater"] = max(number(state["sortHighWater"]), *high)
	}
	_, err = f.write("state.json", state, validateState)
	return ids, err
}
func (f *fileStore) prepare() error {
	if err := f.recover(); err != nil {
		return err
	}
	if len(f.pending) > 0 {
		return errors.New("A todo change is applied and awaiting storage recovery; please retry")
	}
	return nil
}
func validateOperation(op Object) error {
	writes, wok := op["writes"].([]any)
	deletes, dok := op["deletes"].([]any)
	events, eok := op["events"].([]any)
	if op == nil || op["revision"] != float64(0) || !isString(op["id"]) || !finite(op["createdAt"]) || !wok || !dok || !eok {
		return errors.New("Invalid pending todo operation")
	}
	for _, id := range deletes {
		if !positive(id) {
			return errors.New("Invalid pending todo operation")
		}
	}
	for _, r := range writes {
		if err := validateTodo(object(r)); err != nil {
			return err
		}
	}
	if receipt, ok := op["createReceipt"]; ok {
		if err := validateCreateReceipt(object(receipt)); err != nil {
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
		f.known[number(object(value)["id"])] = object(value)["archivedAt"] != nil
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
func (f *fileStore) commit(writes, deletes, events []any, receipt ...Object) error {
	if err := f.prepare(); err != nil {
		return err
	}
	op := Object{"revision": float64(0), "id": uuid(), "createdAt": f.now(), "writes": writes, "deletes": deletes, "events": events}
	if len(receipt) > 0 && receipt[0] != nil {
		op["createReceipt"] = receipt[0]
	}
	if _, err := f.write("operations/"+text(op["id"])+".json", op, validateOperation); err != nil {
		return err
	}
	f.setPending(object(clone(op)))
	return f.recover()
}
func (f *fileStore) recover() error {
	if f.recovering {
		return nil
	}
	if err := f.ensure(); err != nil {
		return err
	}
	if f.now() < f.retryAt {
		return nil
	}
	f.recovering = true
	defer func() { f.recovering = false }()
	names, err := f.names("operations", nil)
	if err != nil {
		return err
	}
	for _, name := range names {
		op, err := f.read("operations/"+name, validateOperation)
		if err != nil {
			return err
		}
		if text(op["id"])+".json" != name {
			return errors.New("Todo operation identity mismatch")
		}
		f.setPending(op)
	}
	for len(f.pending) > 0 {
		op := f.pending[0]
		if err := f.materialize(op); err != nil {
			f.retryAt = f.now() + 3000
			fmt.Fprintln(os.Stderr, "Todo operation is applied; storage recovery will retry:", err)
			break
		}
		f.pending = f.pending[1:]
		f.retryAt = 0
	}
	return nil
}
func (f *fileStore) materialize(op Object) error {
	if receipt := object(op["createReceipt"]); receipt != nil {
		if err := f.publishCreateReceipt(receipt); err != nil {
			return err
		}
	}
	for _, v := range array(op["writes"]) {
		r := object(v)
		target := taskPath(r)
		paths, err := f.paths(number(r["id"]))
		if err != nil {
			return err
		}
		var current Object
		if len(paths) > 0 {
			current, _ = f.readPhysical(number(r["id"]), paths)
		}
		if current == nil || number(current["revision"]) <= number(r["revision"]) {
			written, err := f.write(target, r, validateTodo)
			if err != nil {
				return err
			}
			if !written {
				return errors.New("Todo publication needs its final directory flush; will retry")
			}
		}
		keep := target
		if current != nil && number(current["revision"]) > number(r["revision"]) {
			keep = taskPath(current)
		}
		paths, err = f.paths(number(r["id"]))
		if err != nil {
			return err
		}
		for _, old := range paths {
			if old != keep {
				if err := f.remove(old); err != nil {
					return err
				}
			}
		}
	}
	for _, id := range array(op["deletes"]) {
		paths, err := f.paths(number(id))
		if err != nil {
			return err
		}
		for _, path := range paths {
			if err := f.remove(path); err != nil {
				return err
			}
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
				return errors.New("Todo automation event id conflict")
			}
		} else {
			if _, err := f.write(path, event, validateOutbox); err != nil {
				return err
			}
		}
	}
	return f.remove("operations/" + text(op["id"]) + ".json")
}
func (f *fileStore) get(id float64) (record Object, err error) {
	defer func() {
		if err == nil && record != nil {
			if f.known == nil {
				f.known = map[float64]bool{}
			}
			f.known[id] = record["archivedAt"] != nil
		}
		_, known := f.known[id]
		if err == nil && record == nil && known {
			err = errors.New("Known todo record is temporarily unavailable; restore its files")
		}
	}()

	if err := f.recover(); err != nil {
		return nil, err
	}
	for _, op := range f.pending {
		if contains(array(op["deletes"]), id) {
			return nil, nil
		}
		for _, v := range array(op["writes"]) {
			r := object(v)
			if number(r["id"]) == id {
				return copyObject(r), nil
			}
		}
	}
	paths, err := f.paths(id)
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return nil, nil
	}
	return f.readPhysical(id, paths)
}
func (f *fileStore) iterate(archived any, onError func(string), visit func(Object)) error {
	if err := f.recover(); err != nil {
		return err
	}
	ids := []float64{}
	seen := map[float64]bool{}
	add := func(id float64) {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	directories := []string{}
	if archived != true {
		directories = append(directories, "active")
	}
	if archived != false {
		years, err := f.years()
		if err != nil {
			return err
		}
		for _, year := range years {
			directories = append(directories, "archived/"+year)
		}
	}
	for _, dir := range directories {
		names, err := f.names(dir, onError)
		if err != nil {
			return err
		}
		for _, name := range names {
			id, _ := strconv.ParseFloat(strings.TrimSuffix(name, ".json"), 64)
			add(id)
		}
	}
	knownIDs := []float64{}
	for id, isArchived := range f.known {
		if !seen[id] && (archived == "all" || isArchived == archived) {
			knownIDs = append(knownIDs, id)
		}
	}
	sort.Float64s(knownIDs)
	for _, id := range knownIDs {
		add(id)
	}

	for _, op := range f.pending {
		for _, v := range array(op["writes"]) {
			add(number(object(v)["id"]))
		}
	}
	for _, id := range ids {
		if !positive(id) {
			return errors.New("Invalid todo filename")
		}
		r, err := f.get(id)
		if err != nil {
			if onError == nil {
				return err
			}
			onError(fmt.Sprintf("Todo %.0f is unavailable; its files are preserved", id))
			continue
		}
		if r != nil && (archived == "all" || (r["archivedAt"] != nil) == archived) {
			visit(r)
		}
	}
	return nil
}
func (f *fileStore) outboxRecords(visit func(Object) error) error {
	if err := f.prepare(); err != nil {
		return err
	}
	names, err := f.names("outbox", nil)
	if err != nil {
		return err
	}
	for _, name := range names {
		row, err := f.read("outbox/"+name, validateOutbox)
		if err != nil {
			return err
		}
		if err := visit(row); err != nil {
			return err
		}
	}
	return nil
}

func (f *fileStore) remove(path string) error {
	err := storage.RemoveRegular(filepath.Join(f.root, path), removeFile, syncFile)
	if errors.Is(err, storage.ErrNotRegular) {
		return errors.New("Todo records must be regular files")
	}
	return err
}
func (f *fileStore) readPhysical(id float64, paths []string) (Object, error) {
	var best Object
	var last error
	for _, path := range paths {
		r, err := f.read(path, validateTodo)
		if err == nil && number(r["id"]) != id {
			err = errors.New("Todo filename does not match its ID")
		}
		if err != nil {
			last = err
			continue
		}
		if best == nil || number(r["revision"]) > number(best["revision"]) || r["revision"] == best["revision"] && number(r["updatedAt"]) > number(best["updatedAt"]) {
			best = r
		} else if r["revision"] == best["revision"] && r["updatedAt"] == best["updatedAt"] && !reflect.DeepEqual(r, best) {
			last = errors.New("Conflicting todo copies; files preserved")
		}
	}
	if last != nil && strings.HasPrefix(last.Error(), "Conflicting todo copies") {
		return nil, last
	}
	if best == nil {
		if last == nil {
			last = errors.New("Todo record unavailable")
		}
		return nil, last
	}
	return best, nil
}
func (f *fileStore) paths(id float64) ([]string, error) {
	years, err := f.years()
	if err != nil {
		return nil, err
	}
	paths := []string{fmt.Sprintf("active/%.0f.json", id)}
	for _, year := range years {
		paths = append(paths, fmt.Sprintf("archived/%s/%.0f.json", year, id))
	}
	out := []string{}
	for _, path := range paths {
		exists, err := f.has(path)
		if err != nil {
			return nil, err
		}
		if exists {
			out = append(out, path)
		}
	}
	return out, nil
}
func (f *fileStore) years() ([]string, error) {
	path := filepath.Join(f.root, "archived")
	if err := realDirectory(path); err != nil {
		return nil, err
	}
	entries, err := storage.ReadDir(path)
	if err != nil {
		return nil, err
	}
	years := []string{}
	for _, entry := range entries {
		if !yearPattern.MatchString(entry.Name()) || !entry.IsDir() {
			return nil, errors.New("Todo archive directory unavailable")
		}
		years = append(years, entry.Name())
	}
	sort.Strings(years)
	return years, nil
}
func (f *fileStore) names(dir string, onError func(string)) ([]string, error) {
	path := filepath.Join(f.root, dir)
	if err := realDirectory(path); err != nil {
		return nil, err
	}
	pattern := taskPattern
	if dir == "operations" {
		pattern = operationPattern
	} else if dir == "outbox" {
		pattern = outboxPattern
	}
	entries, err := storage.ReadDir(path)
	if err != nil {
		return nil, err
	}
	names := []string{}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		if !pattern.MatchString(name) {
			if onError == nil {
				return nil, fmt.Errorf("Invalid todo record filename in %s", dir)
			}
			onError("An invalid todo record filename in " + dir + " was preserved")
			continue
		}
		names = append(names, name)
	}
	return names, nil
}
