package sounds

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type ioFailure struct{ error }

func must(err error) {
	if err != nil {
		panic(ioFailure{err})
	}
}
func digest(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }

type recordState struct {
	Path      string                     `json:"path"`
	Target    string                     `json:"target"`
	Known     bool                       `json:"known"`
	Directory *storage.DirectoryIdentity `json:"directory"`
}

func (s *recordState) value() *j.Object {
	var directory any
	if s.Directory != nil {
		directory = j.New("path", s.Directory.Path, "id", s.Directory.ID)
	}
	return j.New("path", s.Path, "target", s.Target, "known", s.Known, "directory", directory)
}
func stateFrom(o *j.Object) *recordState {
	if o == nil {
		return nil
	}
	s := &recordState{Path: str(o.Get("path")), Target: str(o.Get("target")), Known: o.Get("known") == true}
	if d := obj(o.Get("directory")); d != nil {
		s.Directory = &storage.DirectoryIdentity{Path: str(d.Get("path")), ID: str(d.Get("id"))}
	}
	return s
}

type store struct {
	Root, User      string
	State           *recordState
	before          *string
	files           []any
	library         *storage.DirectoryIdentity
	libraryExpected *storage.DirectoryIdentity
	record          *j.Object
	revision        string
	write           func(string, []byte, bool) (bool, error)
	create          func(string, []byte, os.FileMode) (bool, error)
}

func newStore(q *j.Object) *store {
	s := &store{Root: str(q.Get("libraryRoot")), User: str(q.Get("userDir")), State: stateFrom(obj(q.Get("state"))), write: storage.WriteFile, create: storage.CreateFile}
	if d := obj(q.Get("libraryState")); d != nil {
		s.libraryExpected = &storage.DirectoryIdentity{Path: str(d.Get("path")), ID: str(d.Get("id"))}
	}
	return s
}

// Retained work cannot weaken a newer observation of the same profile.
func (s *store) restoreState(value any) {
	expected := stateFrom(obj(value))
	if expected == nil {
		fail(400, "Prepared sound storage identity is required")
	}
	if previous := s.State; previous != nil {
		if previous.Path != expected.Path || previous.Target != expected.Target {
			fail(409, "Prepared sound work belongs to another profile")
		}
		expected.Known = expected.Known || previous.Known
		if previous.Directory != nil && (expected.Directory == nil || len(previous.Directory.Path) >= len(expected.Directory.Path)) {
			expected.Directory = previous.Directory
		}
	}
	s.State = expected
	s.state()
}
func (s *store) state() *recordState {
	if s.User == "" {
		fail(400, "Sound profile directory is required")
	}
	path, err := filepath.Abs(filepath.Join(s.User, "sound-library.json"))
	must(err)
	target, err := storage.CanonicalWritePath(path)
	must(err)
	if s.State == nil {
		s.State = &recordState{Path: path, Target: target}
	} else {
		if s.State.Path != path {
			fail(409, "Sound work belongs to another profile")
		}
		if s.State.Target != target {
			must(errors.New("Sound catalog storage changed; restore its original directory before retrying"))
		}
		if s.State.Directory != nil {
			must(s.State.Directory.Check())
		}
	}
	s.snapshot()
	return s.State
}
func (s *store) snapshot() {
	dir := filepath.Dir(s.State.Target)
	for {
		identity, err := storage.SnapshotDirectory(dir)
		if err == nil {
			s.State.Directory = identity
			return
		}
		if !os.IsNotExist(err) || dir == filepath.Dir(dir) {
			must(err)
		}
		dir = filepath.Dir(dir)
	}
}
func (s *store) stored() (*j.Object, string) {
	if s.record != nil {
		return s.record, s.revision
	}
	st := s.state()
	info, err := storage.Lstat(st.Path)
	if err != nil {
		if os.IsNotExist(err) && !st.Known {
			s.before = nil
			s.record = j.New("version", 1, "labels", j.New(), "presets", []any{})
			s.revision = "missing"
			return s.record, s.revision
		}
		if os.IsNotExist(err) {
			fail(503, "Sound catalog is unavailable; restore its saved record before retrying")
		}
		must(err)
	}
	if !info.Mode().IsRegular() {
		fail(500, "Sound catalog must be a regular file")
	}
	data, err := storage.ReadRegularFile(st.Target)
	must(err)
	st.Known = true
	must(st.Directory.Check())
	raw := string(data)
	s.before = &raw
	decoded, err := j.Decode(data)
	if err != nil {
		fail(500, "Invalid sound catalog JSON; repair its saved record before retrying")
	}
	o := obj(decoded)
	if num(o.Get("version")) != 1 || obj(o.Get("labels")) == nil {
		fail(500, "Invalid sound catalog")
	}
	if _, ok := o.Get("presets").([]any); !ok {
		fail(500, "Invalid sound catalog")
	}
	s.record = o
	s.revision = digest(data)
	return s.record, s.revision
}
func (s *store) inventory() []any {
	if s.files != nil {
		return s.files
	}
	if s.Root == "" {
		fail(400, "Sound recording library is required")
	}
	root, err := storage.CanonicalPath(s.Root)
	must(err)
	root, err = filepath.Abs(root)
	must(err)
	if s.libraryExpected != nil {
		if s.libraryExpected.Path != root {
			must(errors.New("Sound recording library target changed; restore it before retrying"))
		}
		must(s.libraryExpected.Check())
	}
	s.library, err = storage.SnapshotDirectory(root)
	must(err)
	files := []any{}
	var visit func(string)
	visit = func(dir string) {
		entries, err := storage.ReadDir(dir)
		must(err)
		for _, entry := range entries {
			path := filepath.Join(dir, entry.Name())
			if entry.IsDir() {
				visit(path)
			} else if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".opus") {
				relative, err := filepath.Rel(root, path)
				must(err)
				id := filepath.ToSlash(relative)
				folder := filepath.ToSlash(filepath.Dir(relative))
				if folder == "." {
					folder = ""
				}
				performer := ""
				base := entry.Name()
				if len(base) > 2 && base[0] == 'v' {
					i := 1
					for i < len(base) && base[i] >= '0' && base[i] <= '9' {
						i++
					}
					if i > 1 && i < len(base) && base[i] == '-' {
						performer = base[:i]
					}
				}
				files = append(files, j.New("id", id, "file", entry.Name(), "folder", folder, "name", strings.TrimSuffix(entry.Name(), ".opus"), "description", "", "performer", performer, "enabled", false))
			}
		}
	}
	visit(root)
	must(s.library.Check())
	order := collate.New(language.English)
	sort.SliceStable(files, func(i, k int) bool {
		return order.CompareString(str(obj(files[i]).Get("id")), str(obj(files[k]).Get("id"))) < 0
	})
	s.files = files
	return files
}
func withLabels(files []any, stored *j.Object, revision string) *j.Object {
	records := []any{}
	labels := obj(stored.Get("labels"))
	for _, v := range files {
		file := obj(v)
		record := file.Copy().Merge(obj(labels.Get(str(file.Get("id")))))
		for _, key := range []string{"id", "file", "folder"} {
			record.Set(key, file.Get(key))
		}
		records = append(records, record)
	}
	return j.New("revision", revision, "recordings", records, "presets", stored.Get("presets"))
}
func (s *store) load() *j.Object {
	files := s.inventory()
	stored, revision := s.stored()
	return withLabels(files, stored, revision)
}
func label(v *j.Object) *j.Object {
	text := func(key, field string) string {
		value, ok := v.Get(key).(string)
		if !ok {
			fail(400, "%s must be text", field)
		}
		return j.Trim(value)
	}
	n := name(text("name", "Name"))
	enabled, ok := v.Get("enabled").(bool)
	if !ok {
		fail(400, "Available to Clara must be true or false")
	}
	return j.New("name", n, "description", text("description", "Description"), "performer", text("performer", "Performer"), "enabled", enabled)
}
func normalizedPreset(p *j.Object) *j.Object {
	if p == nil {
		fail(400, "Invalid preset")
	}
	if p.Has("loop") {
		if _, ok := p.Get("loop").(bool); !ok {
			fail(400, "Preset loop must be true or false")
		}
	}
	info := label(p.Copy().Merge(j.New("performer", "")))
	sequence, ok := p.Get("sequence").(string)
	if !ok {
		fail(400, "Sequence must be text")
	}
	return j.New("name", info.Get("name"), "description", info.Get("description"), "enabled", info.Get("enabled"), "loop", p.Get("loop") == true, "sequence", j.Trim(sequence))
}

// Only the native publisher's editable values establish a lost save's outcome.
// Read the guarded original catalog; unavailable storage cannot confirm a save.
func (s *store) confirmCatalog(input *j.Object) *j.Object {
	canonical := s.load()
	editable := func(catalog *j.Object) *j.Object {
		recordings, ok := catalog.Get("recordings").([]any)
		if !ok {
			fail(400, "Invalid sound catalog")
		}
		records := make([]any, 0, len(recordings))
		for _, value := range recordings {
			item := obj(value)
			id, ok := item.Get("id").(string)
			if !ok {
				fail(400, "Invalid recording")
			}
			records = append(records, label(item).Copy().Merge(j.New("id", id)))
		}
		sort.Slice(records, func(i, k int) bool { return str(obj(records[i]).Get("id")) < str(obj(records[k]).Get("id")) })
		presets, ok := catalog.Get("presets").([]any)
		if !ok {
			fail(400, "Invalid sound catalog")
		}
		normalized := make([]any, 0, len(presets))
		for _, value := range presets {
			normalized = append(normalized, normalizedPreset(obj(value)))
		}
		return j.New("recordings", records, "presets", normalized)
	}
	matched := s.before != nil && j.DeepEqual(editable(input), editable(canonical))
	if matched {
		must(storage.ConfirmPublication(s.State.Target))
	}
	return j.New("matched", matched, "catalog", canonical)
}

func (s *store) prepare(input any, preview any) *j.Object {
	in := obj(input)
	if in == nil {
		fail(400, "Invalid sound catalog")
	}
	recordings, ok := in.Get("recordings").([]any)
	if !ok {
		fail(400, "Invalid sound catalog")
	}
	presets, ok := in.Get("presets").([]any)
	if !ok {
		fail(400, "Invalid sound catalog")
	}
	files := s.inventory()
	old, revision := s.stored()
	if in.Get("revision") != revision {
		fail(409, "The sound library changed. Reload it before saving.")
	}
	ids := map[string]bool{}
	inventory := []any{}
	for _, v := range files {
		id := str(obj(v).Get("id"))
		ids[id] = true
		inventory = append(inventory, id)
	}
	labels := j.New()
	for _, v := range recordings {
		item := obj(v)
		id, ok := item.Get("id").(string)
		if item == nil || !ok || !ids[id] || labels.Has(id) {
			fail(400, "Unknown or duplicate recording")
		}
		labels.Set(id, label(item))
	}
	if len(labels.Keys()) != len(files) {
		fail(409, "The recordings changed. Reload the sound library.")
	}
	names := map[string]bool{}
	for _, v := range labels.Values() {
		names[str(obj(v).Get("name"))] = true
	}
	normalized := []any{}
	for _, v := range presets {
		p := normalizedPreset(obj(v))
		n := str(p.Get("name"))
		if names[n] {
			fail(400, "Name already used: %s", n)
		}
		names[n] = true
		normalized = append(normalized, p)
	}
	value := j.New("version", 1, "labels", labels, "presets", normalized)
	catalog := withLabels(files, value, revision)
	validation := newResolver(catalog, true)
	if preview != nil {
		validation.validate(str(preview))
	} else {
		for _, v := range normalized {
			validation.validateName(str(obj(v).Get("name")), nil)
		}
	}
	// Preserve metadata from newer readers without accepting unvalidated input keys.
	for _, key := range old.Keys() {
		if key != "version" && key != "labels" && key != "presets" {
			value.Set(key, old.Get(key))
		}
	}
	oldLabels := obj(old.Get("labels"))
	for _, id := range labels.Keys() {
		previous := obj(oldLabels.Get(id))
		for _, key := range previous.Keys() {
			if !obj(labels.Get(id)).Has(key) {
				obj(labels.Get(id)).Set(key, previous.Get(key))
			}
		}
	}
	for _, v := range normalized {
		p := obj(v)
		for _, older := range arr(old.Get("presets")) {
			o := obj(older)
			if o.Get("name") == p.Get("name") {
				for _, key := range o.Keys() {
					if !p.Has(key) {
						p.Set(key, o.Get(key))
					}
				}
				break
			}
		}
	}
	content := string(j.Pretty(value)) + "\n"
	catalog = withLabels(files, value, digest([]byte(content)))
	if preview == nil {
		must(storage.MkdirAllDurable(filepath.Dir(s.State.Path), 0700, (*os.File).Sync))
		must(s.State.Directory.Check())
		s.snapshot()
	}
	var before any
	if s.before != nil {
		before = *s.before
	}
	return j.New("state", s.State.value(), "before", before, "after", content, "inventory", inventory, "library", j.New("path", s.library.Path, "id", s.library.ID), "result", catalog)
}
func (s *store) context() string {
	stored, _ := s.stored()
	presets := []any{}
	for _, v := range arr(stored.Get("presets")) {
		p := obj(v)
		if p.Get("enabled") == true {
			out := j.New()
			for _, key := range []string{"name", "description"} {
				if p.Has(key) {
					out.Set(key, p.Get(key))
				}
			}
			out.Set("loop", p.Get("loop") == true)
			presets = append(presets, out)
		}
	}
	if len(presets) == 0 {
		return ""
	}
	return string(j.Encode(presets))
}
func (s *store) available() *j.Object {
	catalog := s.load()
	groups := j.New()
	sounds := []any{}
	for _, v := range arr(catalog.Get("recordings")) {
		r := obj(v)
		if truth(r.Get("enabled")) {
			key := str(r.Get("name"))
			groups.Set(key, append(arr(groups.Get(key)), r))
		}
	}
	for _, key := range groups.Keys() {
		items := arr(groups.Get(key))
		descriptions := []string{}
		performers := []any{}
		seen := map[string]bool{}
		for _, v := range items {
			r := obj(v)
			if truth(r.Get("description")) {
				descriptions = append(descriptions, j.String(r.Get("description")))
			}
			if truth(r.Get("performer")) {
				p := str(r.Get("performer"))
				if !seen[p] {
					seen[p] = true
					performers = append(performers, p)
				}
			}
		}
		sounds = append(sounds, j.New("name", key, "description", strings.Join(descriptions, "; "), "performers", performers, "takes", len(items)))
	}
	presets := []any{}
	for _, v := range arr(catalog.Get("presets")) {
		if truth(obj(v).Get("enabled")) {
			presets = append(presets, v)
		}
	}
	return j.New("sounds", sounds, "presets", presets)
}
func (s *store) recordingPath(id string) string {
	found := false
	for _, v := range s.inventory() {
		if obj(v).Get("id") == id {
			found = true
			break
		}
	}
	if !found {
		fail(404, "Sound recording not found")
	}
	must(s.library.Check())
	if !strings.HasSuffix(id, ".opus") || filepath.IsAbs(id) || filepath.ToSlash(filepath.Clean(filepath.FromSlash(id))) != id || strings.HasPrefix(id, "../") {
		fail(404, "Sound recording not found")
	}
	path := filepath.Join(s.library.Path, filepath.FromSlash(id))
	must(storage.RealDirectory(filepath.Dir(path)))
	info, err := storage.Lstat(path)
	if err != nil {
		must(err)
	}
	if !info.Mode().IsRegular() {
		fail(404, "Sound recording not found")
	}
	actual, err := storage.CanonicalPath(path)
	must(err)
	if !strings.HasPrefix(actual, s.library.Path+string(filepath.Separator)) {
		fail(404, "Sound recording not found")
	}
	return actual
}

var errConflict = errors.New("The sound library changed. Reload it before saving.")

func (s *store) publish(plan *j.Object) (result any, published bool, err error) {
	defer func() {
		if p := recover(); p != nil {
			switch e := p.(type) {
			case domainError:
				err = e
			case ioFailure:
				err = e.error
			default:
				panic(p)
			}
		}
	}()
	if plan == nil {
		fail(400, "A prepared sound catalog is required")
	}
	s.restoreState(plan.Get("state"))
	st := s.State
	result = plan.Get("result")
	// A retained publication must never overwrite an edit made after its snapshot.
	data, err := storage.ReadRegularFile(st.Target)
	if err != nil && !os.IsNotExist(err) {
		return nil, false, err
	}
	if err == nil && string(data) == str(plan.Get("after")) {
		st.Known = true
		return result, true, storage.ConfirmPublication(st.Path)
	}
	if os.IsNotExist(err) && (plan.Get("before") != nil || st.Known) {
		return nil, false, fmt.Errorf("Saved sound catalog unavailable; restore it before retrying: %w", err)
	}
	if err == nil && string(data) != str(plan.Get("before")) {
		return nil, false, domainError{errConflict.Error(), 409}
	}
	library := obj(plan.Get("library"))
	must((&storage.DirectoryIdentity{Path: str(library.Get("path")), ID: str(library.Get("id"))}).Check())
	files := s.inventory()
	ids := []any{}
	for _, v := range files {
		ids = append(ids, obj(v).Get("id"))
	}
	if !j.DeepEqual(ids, plan.Get("inventory")) {
		fail(409, "The recordings changed. Reload the sound library.")
	}
	must(storage.MkdirAllDurable(filepath.Dir(st.Path), 0700, (*os.File).Sync))
	must(st.Directory.Check())
	s.snapshot()
	published, err = s.write(st.Path, []byte(str(plan.Get("after"))), false)
	if published {
		st.Known = true
	}
	return result, published, err
}

func (s *store) publishLoop(plan *j.Object) (result any, published bool, err error) {
	defer func() {
		if p := recover(); p != nil {
			switch e := p.(type) {
			case domainError:
				err = e
			case ioFailure:
				err = e.error
			default:
				panic(p)
			}
		}
	}()
	if plan == nil {
		fail(400, "A prepared sound loop is required")
	}
	s.restoreState(plan.Get("state"))
	path := str(plan.Get("path"))
	expected := filepath.Join(s.User, "sound-cache", digest([]byte(strings.TrimSuffix(str(plan.Get("after")), "\n")))) + ".loop.json"
	if path != expected {
		fail(400, "Invalid prepared sound loop")
	}
	directory := obj(plan.Get("directory"))
	must((&storage.DirectoryIdentity{Path: str(directory.Get("path")), ID: str(directory.Get("id"))}).Check())
	library := obj(plan.Get("library"))
	must((&storage.DirectoryIdentity{Path: str(library.Get("path")), ID: str(library.Get("id"))}).Check())
	data, e := storage.ReadRegularFile(path)
	if e == nil && string(data) == plan.Get("after") {
		return plan.Get("result"), true, storage.ConfirmPublication(path)
	}
	if e != nil && !os.IsNotExist(e) {
		return nil, false, e
	}
	published, err = s.write(path, []byte(str(plan.Get("after"))), false)
	return plan.Get("result"), published, err
}
