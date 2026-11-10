package settings

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
)

type recordState struct {
	Path, Target string
	Known        bool
	Directory    *storage.DirectoryIdentity
}
type store struct {
	DevicePath, UserPath, Workspace string
	Microphones                     int
	states                          map[string]*recordState
	before                          map[string]any
	plan                            *j.Object
	write                           func(string, []byte, bool) (bool, error)
}

func (s *store) path(kind string) string {
	if kind == "device" {
		return s.DevicePath
	}
	return s.UserPath
}
func stateValue(state *recordState) any {
	var directory any
	if state.Directory != nil {
		directory = j.New("path", state.Directory.Path, "id", state.Directory.ID)
	}
	return j.New("path", state.Path, "target", state.Target, "known", state.Known, "directory", directory)
}
func stateFrom(value *j.Object) *recordState {
	d := object(value.Get("directory"))
	var directory *storage.DirectoryIdentity
	if d != nil {
		directory = &storage.DirectoryIdentity{Path: text(d.Get("path")), ID: text(d.Get("id"))}
	}
	return &recordState{Path: text(value.Get("path")), Target: text(value.Get("target")), Known: value.Get("known") == true, Directory: directory}
}
func (s *store) state(kind string) (*recordState, error) {
	path, err := filepath.Abs(s.path(kind))
	if err != nil {
		return nil, err
	}
	if s.path(kind) == "" {
		return nil, errors.New("Settings record path is required")
	}
	st := s.states[path]
	target, err := storage.CanonicalWritePath(path)
	if err != nil {
		return nil, err
	}
	if st == nil {
		st = &recordState{Path: path, Target: target}
		s.states[path] = st
	} else {
		if st.Target != target {
			return nil, errors.New("Settings storage path changed; restore its original target before retrying")
		}
		if st.Directory != nil {
			if err = st.Directory.Check(); err != nil {
				return nil, err
			}
		}
	}
	if err = s.snapshot(st); err != nil {
		return nil, err
	}
	return st, nil
}
func (s *store) snapshot(st *recordState) error {
	directory := filepath.Dir(st.Target)
	for {
		d, err := storage.SnapshotDirectory(directory)
		if err == nil {
			st.Directory = d
			return nil
		}
		if !os.IsNotExist(err) || filepath.Dir(directory) == directory {
			return err
		}
		directory = filepath.Dir(directory)
	}
}
func (s *store) readRecord(kind string, restore bool) ([]byte, bool) {
	st, err := s.state(kind)
	if err != nil {
		panicStorage(err)
	}
	var data []byte
	if kind == "device" {
		data, err = storage.ReadRegularFile(st.Path)
	} else {
		data, err = storage.ReadRegularFile(st.Target)
	}
	if err != nil {
		if os.IsNotExist(err) && (!st.Known || restore) {
			s.before[st.Path] = nil
			return nil, true
		}
		if os.IsNotExist(err) {
			panicStorage(fmt.Errorf("Settings state unavailable: restore the saved %s configuration before retrying: %w", kind, err))
		}
		if kind == "device" && errors.Is(err, storage.ErrNotRegular) {
			fail("Device settings must be a regular file")
		}
		panicStorage(err)
	}
	st.Known = true
	s.before[st.Path] = string(data)
	if err = st.Directory.Check(); err != nil {
		panicStorage(err)
	}
	return data, false
}
func (s *store) load(kind string) any {
	data, missing := s.readRecord(kind, false)
	if missing {
		return j.New()
	}
	if kind == "device" {
		return parseDevice(data)
	}
	value, err := j.Decode(data)
	if err != nil {
		fail("User preferences must contain valid JSON")
	}
	return value
}
func pretty(v any, newline bool) string {
	var b bytes.Buffer
	if err := json.Indent(&b, j.Encode(v), "", "  "); err != nil {
		panic(err)
	}
	if newline {
		b.WriteByte('\n')
	}
	return b.String()
}
func (s *store) stage(kind string, value any, result any) any {
	path, _ := filepath.Abs(s.path(kind))
	st, err := s.state(kind)
	if err != nil {
		panicStorage(err)
	}
	if st == nil {
		panic("settings mutation without loaded state")
	}
	mode := os.FileMode(0777)
	if kind == "device" {
		parseDevice(j.Encode(value))
		mode = 0700
	}
	if err := storage.MkdirAllDurable(filepath.Dir(st.Target), mode, (*os.File).Sync); err != nil {
		panicStorage(err)
	}
	if err := st.Directory.Check(); err != nil {
		panicStorage(err)
	}
	if err := s.snapshot(st); err != nil {
		panicStorage(err)
	}
	before, ok := s.before[path]
	if !ok {
		panic("settings mutation without a snapshot")
	}
	s.plan = j.New("kind", kind, "state", stateValue(st), "before", before, "after", pretty(value, kind == "device"), "result", result)
	return result
}
func preserveUnknown(old, next, schema *j.Object) *j.Object {
	out := next.Copy()
	for _, key := range old.Keys() {
		if !schema.Has(key) {
			if !out.Has(key) {
				out.Set(key, old.Get(key))
			}
			continue
		}
		if child := object(schema.Get(key)); child != nil && object(old.Get(key)) != nil && object(next.Get(key)) != nil {
			out.Set(key, preserveUnknown(object(old.Get(key)), object(next.Get(key)), child))
		}
	}
	if a, ok := next.Get("mcpServers").([]any); ok {
		servers := []any{}
		serverSchema := j.New("name", "string", "title", "string", "description", "string", "group", "string", "transport", "string", "url", "string", "headers", "stringRecord", "command", "string", "args", "strings", "env", "stringRecord")
		for _, v := range a {
			n := object(v)
			for _, previous := range array(old.Get("mcpServers")) {
				o := object(previous)
				if o != nil && o.Get("name") == n.Get("name") {
					n = preserveUnknown(o, n, serverSchema)
					break
				}
			}
			servers = append(servers, n)
		}
		out.Set("mcpServers", servers)
	}
	return out
}
func (s *store) saveDevice(value any, editor bool) any {
	input := object(value)
	if input == nil {
		fail("Settings payload must be an object")
	}
	if editor {
		input = validateDevice(value, s.Microphones)
	} else {
		input = cloneObject(input)
	}
	raw := object(s.load("device"))
	previous := deviceFrom(raw)
	if editor {
		wake := cloneObject(object(previous.Get("wakeWord")))
		if w := object(input.Get("wakeWord")); w != nil {
			wake.Set("phrase", w.Get("phrase"))
			wake.Set("threshold", w.Get("threshold"))
		}
		input.Set("wakeWord", wake)
	}
	for _, key := range []string{"subconsciousEnabled", "reasoningLevels", "defaultReasoningEffort", "speechVolume", "breathingVolume", "innerVoiceModel", "contextSize", "memoryContext", "chatCompaction", "presenceContextMessages", "toolIntentGuard"} {
		if input.Get(key) == nil && previous.Has(key) {
			input.Set(key, previous.Get(key))
		}
	}
	// Older clients can edit access without erasing exposure choices they omit.
	incomingProfiles := object(object(input.Get("toolPermissions")).Get("profiles"))
	previousProfiles := object(object(previous.Get("toolPermissions")).Get("profiles"))
	for _, id := range incomingProfiles.Keys() {
		profile := object(incomingProfiles.Get(id))
		old := object(previousProfiles.Get(id))
		if !profile.Has("exposure") && old.Has("exposure") {
			profile.Set("exposure", j.Clone(old.Get("exposure")))
		}
	}
	saved := deviceFrom(input)
	schema := cloneObject(fields)
	schema.Set("activityHeartbeatMs", "any")
	schema.Set("workspace", "retired")
	schema.Set("defaultBreathingPreset", "retired")
	data := preserveUnknown(raw, saved, schema)
	if saved.Has("memoryContext") {
		data.Set("memoryContext", saved.Get("memoryContext"))
	}
	return s.stage("device", data, j.New("previous", previous, "saved", saved))
}
func (s *store) saveUser(value any) any {
	raw := s.load("user")
	previous := userFrom(raw, s.Workspace)
	input := object(value)
	if input == nil {
		fail("User preferences payload must be an object")
	}
	input = input.Copy()
	if input.Get("defaultBreathingPreset") == nil && previous.Has("defaultBreathingPreset") {
		input.Set("defaultBreathingPreset", previous.Get("defaultBreathingPreset"))
	}
	saved := userFrom(input, s.Workspace)
	data := preserveUnknown(object(raw), saved, j.New("workspace", "string", "defaultBreathingPreset", "string"))
	return s.stage("user", data, j.New("previous", previous, "saved", saved))
}

var errConflict = errors.New("Settings changed while this save was pending; the newer configuration was preserved. Read it again before saving.")

func equivalent(a, b string) bool {
	if a == b {
		return true
	}
	x, e := j.Decode([]byte(a))
	if e != nil {
		return false
	}
	y, e := j.Decode([]byte(b))
	if e != nil {
		return false
	}
	left, e := j.Canonical(x)
	if e != nil {
		return false
	}
	right, e := j.Canonical(y)
	return e == nil && left == right
}
func (s *store) publish(p *j.Object) (result any, published bool, err error) {
	if p == nil {
		return nil, false, inputError("A prepared settings save is required")
	}
	kind := text(p.Get("kind"))
	if kind != "device" && kind != "user" {
		return nil, false, inputError("Invalid settings record kind")
	}
	expected := stateFrom(object(p.Get("state")))
	path, e := filepath.Abs(s.path(kind))
	if e != nil {
		return nil, false, e
	}
	if expected.Path != path {
		return nil, false, inputError("Settings save belongs to another record")
	}
	s.states[path] = expected
	st, e := s.state(kind)
	if e != nil {
		return nil, false, e
	}
	after, ok := p.Get("after").(string)
	if !ok {
		return nil, false, inputError("Invalid prepared settings save")
	}
	var data []byte
	if kind == "device" {
		data, e = storage.ReadRegularFile(path)
	} else {
		data, e = storage.ReadRegularFile(st.Target)
	}
	if e != nil && !os.IsNotExist(e) {
		return nil, false, e
	}
	if e == nil && equivalent(string(data), after) {
		st.Known = true
		return p.Get("result"), true, storage.ConfirmPublication(st.Target)
	}
	if os.IsNotExist(e) && p.Get("before") != nil {
		return nil, false, fmt.Errorf("Saved settings are unavailable; restore the record to resume this save: %w", e)
	}
	if e == nil && !equivalent(string(data), text(p.Get("before"))) {
		return nil, false, errConflict
	}
	if kind == "device" {
		_, validation := checked(func() any { return parseDevice([]byte(after)) })
		if validation != nil {
			return nil, false, validation
		}
	}
	if kind == "device" {
		published, err = s.write(path, []byte(after), false)
	} else {
		replace, mode := storage.ReplaceFile, os.FileMode(0666)
		if info, e := storage.Stat(st.Target); e == nil {
			replace = storage.ReplaceFilePreservingMode
			mode = info.Mode().Perm()
		} else if !os.IsNotExist(e) {
			return nil, false, e
		}
		published, err = replace(st.Target, []byte(after), mode)
	}
	if published {
		st.Known = true
	}
	return p.Get("result"), published, err
}

type storageError struct{ error }

func panicStorage(err error) { panic(storageError{err}) }
func evaluate(f func() any) (result any, err error) {
	defer func() {
		if v := recover(); v != nil {
			switch e := v.(type) {
			case inputError:
				err = e
			case storageError:
				err = e.error
			default:
				panic(v)
			}
		}
	}()
	return f(), nil
}

// The master control changes only its own field, retaining legacy and unknown
// configuration without routing it through the general editor projection.
func (s *store) setSubconscious(value any) any {
	enabled, ok := value.(bool)
	if !ok {
		fail("enabled must be a boolean")
	}
	raw := object(s.load("device"))
	previous := deviceFrom(raw)
	next := raw.Copy()
	next.Set("subconsciousEnabled", enabled)
	return s.stage("device", next, j.New("previous", previous, "saved", deviceFrom(next)))
}
