// Package calendarsync reconciles complete remote snapshots with the existing event owner.
package calendarsync

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"sync"
	"time"

	calendar "github.com/aristath/go-calendar"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type Object = map[string]any
type Engine struct {
	mu     sync.Mutex
	events func(Object) (any, error)
	write  func(string, []byte, bool) (bool, error)
	flush  func(string) error
}

func NewEngine(events func(Object) (any, error)) *Engine {
	return &Engine{events: events, write: storage.WriteFile, flush: func(path string) error { return storage.FlushDirectory(path, (*os.File).Sync) }}
}
func object(v any) Object    { r, _ := v.(map[string]any); return r }
func obj(v any) *j.Object    { r, _ := v.(*j.Object); return r }
func arr(v any) []any        { r, _ := v.([]any); return r }
func str(v any) string       { r, _ := v.(string); return r }
func num(v any) float64      { r, _ := v.(float64); return r }
func ordered(v any) any      { b, _ := j.Marshal(v, false); r, _ := j.Decode(b); return r }
func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(j.UTF8(s)))) }
func finite(v any) bool      { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }
func stringsOnly(v any) bool {
	a, ok := v.([]any)
	if !ok {
		return false
	}
	for _, v := range a {
		if _, ok := v.(string); !ok {
			return false
		}
	}
	return true
}
func copyObject(v Object) Object {
	if v == nil {
		return Object{}
	}
	return maps.Clone(v)
}
func sorted(v any) any {
	switch x := v.(type) {
	case *j.Object:
		if x == nil {
			return nil
		}
		r := j.New()
		keys := x.Keys()
		sort.Slice(keys, func(a, b int) bool { return j.CompareUTF16(keys[a], keys[b]) })
		for _, key := range keys {
			r.Set(key, sorted(x.Get(key)))
		}
		return r
	case []any:
		r := []any{}
		for _, v := range x {
			r = append(r, sorted(v))
		}
		return r
	default:
		return v
	}
}
func intent(v any) string { return digest(string(j.Encode(sorted(ordered(v))))) }
func hash(v Object) any {
	if v == nil {
		return nil
	}
	r := copyObject(v)
	for _, key := range []string{"id", "revision", "createdAt", "updatedAt"} {
		delete(r, key)
	}
	metadata := copyObject(object(v["metadata"]))
	delete(metadata, "calendarSync")
	r["metadata"] = metadata
	return intent(r)
}
func reference(v Object) Object {
	r := object(object(v["metadata"])["calendarSync"])
	_, calendarOK := r["calendar"].(string)
	_, uidOK := r["uid"].(string)
	if !calendarOK || !uidOK {
		return nil
	}
	return Object{"calendar": r["calendar"], "uid": r["uid"]}
}
func initial(id any) Object {
	return Object{"localId": id, "localHash": nil, "remoteVersion": nil, "components": []any{}, "remoteModifiedAt": float64(0)}
}

var folderPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

type request struct {
	engine   *Engine
	q, guard Object
	changed  bool
	failures map[string]error
	files    map[string]bool
	config   *calendar.Config
}

func (e *Engine) Run(input Object) Object {
	e.mu.Lock()
	defer e.mu.Unlock()
	previous := object(input["guard"])
	guard := Object{"directories": copyObject(object(previous["directories"])), "files": append([]any{}, arr(previous["files"])...)}
	r := &request{engine: e, q: copyObject(input), guard: guard, failures: map[string]error{}, files: map[string]bool{}}
	for _, path := range arr(guard["files"]) {
		r.files[str(path)] = true
	}
	value, err := r.run()
	reply := Object{"result": value, "guard": guard, "changed": r.changed}
	if err != nil {
		reply["error"] = err.Error()
	}
	return reply
}
func (r *request) event(op string, fields Object) (any, error) {
	q := Object{"op": op, "directory": r.q["directory"], "handle": r.q["handle"], "calendarConfig": r.q["calendarConfig"]}
	maps.Copy(q, fields)
	if now, ok := r.q["now"]; ok {
		q["now"] = now
	}
	return r.engine.events(q)
}
func (r *request) items() ([]any, error) { v, e := r.event("snapshot", nil); return arr(v), e }
func (r *request) record(id any) (Object, error) {
	if id == nil {
		return nil, nil
	}
	v, e := r.event("record", Object{"id": id})
	return object(v), e
}
func (r *request) mutate(op string, fields Object) (any, error) {
	v, e := r.event(op, fields)
	if e == nil && (object(v) != nil || v == true) {
		r.changed = true
	}
	return v, e
}
func (r *request) now() float64 {
	if now, ok := r.q["now"]; ok {
		return num(now)
	}
	return float64(time.Now().UnixMilli())
}
func (r *request) path(calendarID, uid string) string {
	return filepath.Join(str(r.q["syncDirectory"]), digest(calendarID), digest(uid)+".json")
}
func (r *request) remember(path string) {
	if !r.files[path] {
		r.files[path] = true
		r.guard["files"] = append(arr(r.guard["files"]), path)
	}
}
func (r *request) directory(path string) error {
	directories := object(r.guard["directories"])
	if directories == nil {
		directories = Object{}
		r.guard["directories"] = directories
	}
	if id := str(directories[path]); id != "" {
		return (&storage.DirectoryIdentity{Path: path, ID: id}).Check()
	}
	d, e := storage.SnapshotDirectory(path)
	if e == nil {
		directories[path] = d.ID
	}
	return e
}
func (r *request) load() (*j.Object, error) {
	root := str(r.q["syncDirectory"])
	for path := range object(r.guard["directories"]) {
		if err := r.directory(path); err != nil {
			if path == root {
				return nil, err
			}
			r.failures[path] = err
		}
	}
	groups := j.New()
	exists, err := storage.Exists(root)
	if err != nil || !exists {
		return groups, err
	}
	if err = r.directory(root); err != nil {
		return nil, err
	}
	folders, err := storage.ReadDirectory(root)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	for _, folder := range folders {
		dir := filepath.Join(root, folder.Name())
		if !folderPattern.MatchString(folder.Name()) {
			r.failures[dir] = errors.New("Invalid calendar sync folder")
			continue
		}
		if err = r.directory(dir); err != nil {
			r.failures[dir] = err
			continue
		}
		// Confirm visible publications after an interrupted directory flush, once per directory.
		if err = r.engine.flush(dir); err != nil {
			r.failures[dir] = err
			continue
		}
		entries, err := storage.ReadDirectory(dir)
		if err != nil {
			r.failures[dir] = err
			continue
		}
		for _, entry := range entries {
			if filepath.Ext(entry.Name()) != ".json" {
				continue
			}
			path := filepath.Join(dir, entry.Name())
			seen[path] = true
			r.remember(path)
			record, err := read(path)
			if err != nil {
				r.failures[path] = err
				continue
			}
			calendarID, uid := str(record["calendar"]), str(record["uid"])
			if path != r.path(calendarID, uid) {
				r.failures[path] = errors.New("Calendar sync record identity does not match its filename")
				continue
			}
			groups.Ensure(calendarID).Set(uid, record["link"])
		}
	}
	for path := range r.files {
		if !seen[path] {
			r.failures[path] = errors.New("Calendar sync record is unavailable; restore it before retrying")
		}
	}
	return groups, nil
}
func read(path string) (Object, error) {
	data, err := storage.ReadRegularFile(path)
	if err != nil {
		return nil, err
	}
	var value any
	if err = j.Unmarshal(data, &value); err != nil {
		return nil, errors.New("Unreadable event JSON")
	}
	record := object(value)
	link := object(record["link"])
	stringOrNull := func(key string) bool {
		v, present := link[key]
		_, ok := v.(string)
		return present && (v == nil || ok)
	}
	id, present := link["localId"]
	validID := present && (id == nil || (j.SafeInteger(id) && num(id) > 0))
	_, calendarOK := record["calendar"].(string)
	_, uidOK := record["uid"].(string)
	if !calendarOK || !uidOK || !validID || !stringOrNull("localHash") || !stringOrNull("remoteVersion") || !stringsOnly(link["components"]) || !finite(link["remoteModifiedAt"]) {
		return nil, errors.New("Invalid calendar sync record")
	}
	if value, present := link["pending"]; present {
		p := object(value)
		_, hasEvent := p["event"]
		if p == nil || !hasEvent || (p["event"] != nil && object(p["event"]) == nil) || !stringsOnly(p["components"]) || !finite(p["modifiedAt"]) {
			return nil, errors.New("Invalid pending calendar write")
		}
	}
	return record, nil
}
func (r *request) save(calendarID, uid string, link Object) error {
	path := r.path(calendarID, uid)
	dir := filepath.Dir(path)
	if err := storage.MkdirAllDurable(dir, 0700, (*os.File).Sync); err != nil {
		return err
	}
	if err := r.directory(str(r.q["syncDirectory"])); err != nil {
		return err
	}
	if err := r.directory(dir); err != nil {
		return err
	}
	// Retain the predecessor's field order and ordinary, unwrapped record format.
	value := obj(ordered(link))
	out := j.New()
	for _, key := range []string{"localId", "localHash", "remoteVersion", "components", "remoteModifiedAt"} {
		out.Set(key, value.Get(key))
	}
	if value.Has("pending") {
		p := obj(value.Get("pending"))
		out.Set("pending", j.New("event", p.Get("event"), "modifiedAt", p.Get("modifiedAt"), "components", p.Get("components")).Merge(p))
	}
	for _, key := range value.Keys() {
		if !out.Has(key) {
			out.Set(key, value.Get(key))
		}
	}
	published, err := r.engine.write(path, append(j.Pretty(j.New("calendar", calendarID, "uid", uid, "link", out)), '\n'), false)
	if published {
		r.remember(path)
	}
	return err
}
func (r *request) run() (any, error) {
	if r.q["op"] == "config" {
		config, err := calendar.LoadConfig(str(r.q["calendarConfig"]))
		if err != nil {
			return nil, err
		}
		return validateConfig(config.Sync)
	}
	root := str(r.q["syncDirectory"])
	if root == "" || !filepath.IsAbs(root) {
		return nil, errors.New("Calendar sync directory must be absolute")
	}
	if str(r.q["directory"]) == "" {
		return nil, errors.New("Event directory is required")
	}
	switch r.q["op"] {
	case "scan":
		state, err := r.load()
		if err != nil {
			return nil, err
		}
		return r.scan(state)
	case "step":
		return r.step()
	case "ack":
		return r.ack()
	default:
		return nil, errors.New("Unknown calendar sync operation")
	}
}
func validateConfig(value any) (any, error) {
	if value == nil {
		return nil, nil
	}
	v := object(value)
	calendars, ok := v["calendars"].([]any)
	if !ok {
		return nil, errors.New("Invalid calendar sync configuration")
	}
	if len(calendars) == 0 {
		return nil, nil
	}
	interval := j.Number(v["intervalMs"])
	valid := str(v["server"]) != "" && j.SafeInteger(interval) && num(interval) > 0
	seen := map[string]bool{}
	found := false
	for _, value := range calendars {
		c := object(value)
		uid := str(c["uid"])
		valid = valid && uid != "" && str(c["name"]) != "" && !seen[uid]
		seen[uid] = true
		found = found || uid == str(v["defaultCalendar"])
	}
	if !valid || !found {
		return nil, errors.New("Invalid calendar sync configuration")
	}
	v["intervalMs"] = interval
	return v, nil
}
func (r *request) scan(state *j.Object) (any, error) {
	snapshot := object(r.q["snapshot"])
	remote, ok := snapshot["events"].([]any)
	_, writableOK := snapshot["writable"].(bool)
	sources := map[string]any{}
	if !ok || !writableOK {
		return nil, errors.New("Incomplete Evolution snapshot")
	}
	for _, value := range remote {
		v := object(value)
		uid := str(v["uid"])
		if uid == "" || str(v["version"]) == "" || !stringsOnly(v["components"]) || sources[uid] != nil {
			return nil, errors.New("Incomplete Evolution snapshot")
		}
		sources[uid] = value
	}
	calendarID := str(r.q["calendar"])
	links := state.Ensure(calendarID)
	items, err := r.items()
	if err != nil {
		return nil, err
	}
	linked := map[float64]bool{}
	for _, group := range state.Values() {
		for _, value := range obj(group).Values() {
			linked[num(object(value)["localId"])] = true
		}
	}
	for _, value := range items {
		item := object(value)
		ref := reference(item)
		id := item["id"]
		if ref != nil && ref["calendar"] == calendarID && object(links.Get(str(ref["uid"])))["localId"] == nil {
			link := object(links.Get(str(ref["uid"])))
			if link == nil {
				link = initial(id)
				links.Set(str(ref["uid"]), link)
			}
			link["localId"] = id
		} else if ref == nil && !linked[num(id)] {
			target, configured := object(object(item["metadata"])["calendarSync"])["calendar"].(string)
			if !configured {
				target = str(r.q["defaultCalendar"])
			}
			if calendarID == target {
				uid := fmt.Sprintf("clara-%.0f-%s", num(id), digest(str(r.q["directory"]))[:16])
				link := object(links.Get(uid))
				if link == nil {
					link = initial(id)
					links.Set(uid, link)
				}
				link["localId"] = id
			}
		}
	}
	for _, value := range remote {
		uid := str(object(value)["uid"])
		if !links.Has(uid) {
			links.Set(uid, initial(nil))
		}
	}
	items = []any{}
	diagnostics := []any{}
	paths := []string{}
	for path := range r.failures {
		paths = append(paths, path)
	}
	slices.Sort(paths)
	for _, path := range paths {
		diagnostics = append(diagnostics, fmt.Sprintf("%s: %v", path, r.failures[path]))
	}
	for _, uid := range links.Keys() {
		path := r.path(calendarID, uid)
		if r.failures[path] != nil || r.failures[filepath.Dir(path)] != nil {
			continue
		}
		files := []any{}
		if r.files[path] {
			files = append(files, path)
		}
		items = append(items, Object{"uid": uid, "localId": object(links.Get(uid))["localId"], "source": sources[uid], "guard": Object{"files": files}})
	}
	return Object{"items": items, "errors": diagnostics}, nil
}
func (r *request) link() (string, string, Object, error) {
	item := object(r.q["item"])
	calendarID, uid := str(r.q["calendar"]), str(item["uid"])
	if calendarID == "" || uid == "" {
		return "", "", nil, errors.New("Calendar and event identity are required")
	}
	path := r.path(calendarID, uid)
	for _, dir := range []string{str(r.q["syncDirectory"]), filepath.Dir(path)} {
		exists, err := storage.Exists(dir)
		if err != nil {
			return "", "", nil, err
		}
		if exists || object(r.guard["directories"])[dir] != nil {
			if err = r.directory(dir); err != nil {
				return "", "", nil, err
			}
		}
	}
	record, err := read(path)
	var link Object
	if err == nil {
		r.remember(path)
		link = object(record["link"])
		if record["calendar"] != calendarID || record["uid"] != uid {
			return "", "", nil, errors.New("Calendar sync record identity does not match its filename")
		}
	} else if !os.IsNotExist(err) || r.files[path] {
		return "", "", nil, err
	}
	if id := item["localId"]; id != nil && (!j.SafeInteger(id) || num(id) <= 0) {
		return "", "", nil, errors.New("Invalid calendar sync event identity")
	}
	if link == nil {
		link = initial(item["localId"])
	} else if link["localId"] == nil {
		link["localId"] = item["localId"]
	}
	return calendarID, uid, link, nil
}
func (r *request) configuration() (*calendar.Config, error) {
	if r.config == nil {
		config, err := calendar.LoadConfig(str(r.q["calendarConfig"]))
		if err != nil {
			return nil, err
		}
		r.config = &config
	}
	return r.config, nil
}
func stringValues(value any) []string {
	result := []string{}
	for _, v := range arr(value) {
		result = append(result, str(v))
	}
	return result
}
func (r *request) complete(desired, current any) (bool, error) {
	config, err := r.configuration()
	if err != nil {
		return false, err
	}
	return calendar.ICalendarWriteComplete(stringValues(desired), stringValues(current), config.TimeZone)
}
func (r *request) calculate(op string, fields Object) (any, error) {
	config, err := r.configuration()
	if err != nil {
		return nil, err
	}
	q := Object{"operation": op}
	maps.Copy(q, fields)
	data, err := j.Marshal(q, false)
	if err != nil {
		return nil, err
	}
	data, err = calendar.EvaluateJSON(context.Background(), data, *config, calendar.Evaluate)
	if err != nil {
		return nil, err
	}
	var result any
	err = j.Unmarshal(data, &result)
	return result, err
}
func (r *request) step() (any, error) {
	calendarID, uid, link, err := r.link()
	if err != nil {
		return nil, err
	}
	source := object(object(r.q["item"])["source"])
	current, err := r.record(link["localId"])
	if err != nil {
		return nil, err
	}
	localHash := hash(current)
	localChanged := localHash != link["localHash"]
	version := source["version"]
	remoteChanged := version != link["remoteVersion"]
	pending := object(link["pending"])
	if !localChanged && !remoteChanged && pending == nil {
		return nil, nil
	}
	var decoded Object
	if source != nil {
		value, err := r.calculate("icalDecode", Object{"components": source["components"]})
		if err != nil {
			return nil, err
		}
		decoded = object(value)
		if decoded["uid"] != uid {
			return nil, errors.New("Evolution event UID mismatch")
		}
	}
	observed := r.now()
	localAt := float64(0)
	if current != nil {
		localAt = num(current["updatedAt"])
	} else if link["localId"] != nil {
		v, err := r.event("deletedAt", Object{"id": link["localId"]})
		if err != nil {
			return nil, err
		}
		if v == nil {
			return nil, errors.New("Local event is unavailable; restore it before syncing")
		}
		localAt = num(v)
	}
	remoteAt := observed
	if decoded != nil {
		remoteAt = num(decoded["modifiedAt"])
		if remoteAt == 0 {
			remoteAt = num(link["remoteModifiedAt"])
			if remoteChanged {
				remoteAt = observed
			}
		}
	}
	pull := remoteChanged && (!localChanged || remoteAt > localAt)
	if pending != nil {
		ourWrite := false
		if remoteChanged {
			components := source["components"]
			if source == nil {
				components = []any{}
			}
			complete, err := r.complete(pending["components"], components)
			if err != nil {
				return nil, err
			}
			if complete {
				r.q["write"] = Object{"intent": intent(pending), "current": pending["event"]}
				r.q["response"] = Object{"version": version, "components": components}
				if _, err = r.ack(); err != nil {
					return nil, err
				}
				return r.step()
			}
			config, err := r.configuration()
			if err != nil {
				return nil, err
			}
			value, err := calendar.ICalendarWriteInProgress(stringValues(link["components"]), stringValues(pending["components"]), stringValues(components), config.TimeZone)
			if err != nil {
				return nil, err
			}
			ourWrite = value
		}
		if localHash != hash(object(pending["event"])) {
			delete(link, "pending")
			if ourWrite {
				pull = false
			}
		} else if remoteChanged && !ourWrite && remoteAt > num(pending["modifiedAt"]) && version != link["remoteVersion"] {
			delete(link, "pending")
		} else {
			pull = false
		}
	}
	if pull {
		if err = r.save(calendarID, uid, link); err != nil {
			return nil, err
		}
		var applied Object
		if event := object(decoded["event"]); event != nil {
			metadata := copyObject(object(current["metadata"]))
			for _, key := range []string{"location", "status", "url", "organizer", "attendees", "reminderMinutesBefore"} {
				delete(metadata, key)
			}
			maps.Copy(metadata, object(event["metadata"]))
			metadata["calendarSync"] = Object{"calendar": calendarID, "uid": uid}
			input := copyObject(event)
			input["metadata"] = metadata
			if current != nil {
				applied = current
				if hash(input) != localHash {
					value, err := r.mutate("update", Object{"id": current["id"], "patch": input, "context": Object{"expectedRevision": current["revision"]}})
					if err != nil {
						return nil, err
					}
					applied = object(value)
					if applied == nil {
						return nil, errors.New("Local event changed during sync; retrying")
					}
				}
				link["localId"] = applied["id"]
			} else {
				items, err := r.items()
				if err != nil {
					return nil, err
				}
				for _, value := range items {
					item := object(value)
					if reflect.DeepEqual(reference(item), Object{"calendar": calendarID, "uid": uid}) {
						applied = item
						break
					}
				}
				if applied == nil {
					value, err := r.mutate("create", Object{"input": input})
					if err != nil {
						return nil, err
					}
					applied = object(value)
				}
				link["localId"] = applied["id"]
			}
		} else if current != nil {
			value, err := r.mutate("delete", Object{"id": current["id"], "context": Object{"expectedRevision": current["revision"]}})
			if err != nil {
				return nil, err
			}
			if value != true {
				return nil, errors.New("Local event changed during sync; retrying")
			}
		}
		link["localHash"] = hash(applied)
		link["remoteVersion"] = version
		link["components"] = source["components"]
		if source == nil {
			link["components"] = []any{}
		}
		link["remoteModifiedAt"] = remoteAt
		delete(link, "pending")
		return nil, r.save(calendarID, uid, link)
	}
	if r.q["writable"] == true {
		pending = object(link["pending"])
		if pending == nil {
			components := any([]any{})
			if current != nil {
				before := link["components"]
				if source != nil {
					before = source["components"]
				}
				components, err = r.calculate("icalEncode", Object{"event": current, "uid": uid, "components": before, "modifiedAt": localAt})
				if err != nil {
					return nil, err
				}
			}
			pending = Object{"event": current, "modifiedAt": localAt, "components": components}
			link["pending"] = pending
		}
		if err = r.save(calendarID, uid, link); err != nil {
			return nil, err
		}
		fresh, err := r.record(link["localId"])
		if err != nil {
			return nil, err
		}
		if hash(fresh) != localHash {
			delete(link, "pending")
			if err = r.save(calendarID, uid, link); err != nil {
				return nil, err
			}
			return nil, errors.New("Local event changed during sync; retrying")
		}
		var observed any
		if current != nil {
			observed = Object{"id": current["id"], "revision": current["revision"], "metadata": current["metadata"]}
		}
		return Object{"version": version, "components": pending["components"], "current": observed, "intent": intent(pending)}, nil
	}
	if localChanged {
		return nil, errors.New("Calendar is read-only; the local change has not been sent")
	}
	return nil, nil
}
func (r *request) ack() (any, error) {
	calendarID, uid, link, err := r.link()
	if err != nil {
		return nil, err
	}
	response := object(r.q["response"])
	version, present := response["version"]
	_, stringVersion := version.(string)
	if !present || (version != nil && (!stringVersion || str(version) == "")) || !stringsOnly(response["components"]) {
		return nil, errors.New("Invalid Evolution write response")
	}
	write := object(r.q["write"])
	pending := object(link["pending"])
	if pending == nil {
		if link["remoteVersion"] == version && reflect.DeepEqual(link["components"], response["components"]) {
			return nil, storage.ConfirmPublication(r.path(calendarID, uid))
		}
		return nil, errors.New("Calendar sync state changed; retrying")
	}
	if write["intent"] != intent(pending) {
		return nil, errors.New("Calendar sync state changed; retrying")
	}
	// A provider may retain nominal detached occurrences or normalize content.
	// Require a complete receipt without demanding byte/canonical equality here.
	wanted, actual := len(arr(pending["components"])), len(arr(response["components"]))
	if actual < wanted || (wanted == 0) != (actual == 0) || (version == nil) != (actual == 0) {
		return nil, errors.New("Evolution did not confirm the complete requested series")
	}
	link["localHash"] = hash(object(pending["event"]))
	link["remoteVersion"] = version
	link["components"] = response["components"]
	link["remoteModifiedAt"] = pending["modifiedAt"]
	if current := object(write["current"]); current != nil {
		metadata := copyObject(object(current["metadata"]))
		metadata["calendarSync"] = Object{"calendar": calendarID, "uid": uid}
		if _, err = r.mutate("update", Object{"id": current["id"], "patch": Object{"metadata": metadata}, "context": Object{"expectedRevision": current["revision"]}}); err != nil {
			return nil, err
		}
	}
	delete(link, "pending")
	return nil, r.save(calendarID, uid, link)
}
