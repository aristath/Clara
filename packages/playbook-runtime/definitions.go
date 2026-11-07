package playbooks

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	j "github.com/aristath/go-storage/jsonvalue"
	textunicode "golang.org/x/text/encoding/unicode"
)

type definitions struct{ core, user string }

// DefinitionRequest serializes registry reads and canonical definition edits.
// The runtime store and its execution supervisor remain separate owners.
func (e *Engine) DefinitionRequest(q *Object) (any, error) {
	e.definitionsMu.Lock()
	defer e.definitionsMu.Unlock()
	if q.Get("op") != "sourceHashes" {
		if _, err := e.definitionSource(q, true); err != nil {
			return nil, err
		}
	}
	value, err := definitionRequest(q)
	if err == nil && q.Get("op") == "list" {
		value = e.isolateDefinitionEntries(q, value)
	}
	if err == nil && q.Get("op") != "sourceHashes" {
		err = e.rememberDefinitionSources(q, value)
	}
	return value, err
}

func (e *Engine) ListDefinitionEntries(core, user string) ([]any, error) {
	value, err := e.DefinitionRequest(j.New("corePlaybookDir", core, "userPlaybookDir", user, "op", "list"))
	if err != nil {
		return nil, err
	}
	return value.([]any), nil
}

func (e *Engine) ReadDefinitionFile(core, user, id, name string) (*Object, error) {
	value, err := e.DefinitionRequest(j.New("corePlaybookDir", core, "userPlaybookDir", user, "op", "readFile", "args", []any{id, name}))
	if err != nil {
		return nil, err
	}
	return value.(*Object), nil
}

var stepFilename = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)
var inputName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)

var fileLanguages = map[string]string{
	".sh": "shell", ".md": "markdown", ".py": "python",
	".js": "javascript", ".mjs": "javascript", ".json": "json", ".txt": "plaintext",
}

func protectedFile(name string) bool {
	return includes(strings.ToLower(name), "playbook.js", "playbook.json")
}
func fileLanguage(name string) string {
	if language, ok := fileLanguages[strings.ToLower(filepath.Ext(name))]; ok {
		return language
	}
	return "plaintext"
}
func editableFile(name string) bool {
	ext := filepath.Ext(name)
	_, ok := fileLanguages[strings.ToLower(ext)]
	return ext != name && ok
}
func checkFilename(name string) error {
	if !stepFilename.MatchString(name) {
		return fmt.Errorf("Invalid filename %q", name)
	}
	if !editableFile(name) {
		ext := filepath.Ext(name)
		if ext == "" {
			ext = name
		}
		return fmt.Errorf("Unsupported file type %q", ext)
	}
	return nil
}
func folderPlaybook(dir string) (bool, error) {
	entries, err := storage.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if entry.Name() == "playbook.js" && entry.Type().IsRegular() {
			return true, nil
		}
	}
	return false, nil
}
func readDefinitionText(file string) ([]byte, error) {
	data, err := storage.ReadFile(file)
	if err == nil && !utf8.Valid(data) {
		data, err = textunicode.UTF8.NewDecoder().Bytes(data)
	}
	return data, err
}
func readDefinitionJSON(file string) (any, error) {
	data, err := readDefinitionText(file)
	if err != nil {
		return nil, err
	}
	return j.Decode(data)
}
func definitionJSON(value any) string {
	var out bytes.Buffer
	_ = json.Indent(&out, j.Encode(value), "", "  ")
	return out.String() + "\n"
}
func definitionWrite(file, content string) error {
	_, err := storage.ReplaceFile(file, []byte(j.UTF8(content)), 0666)
	return err
}

func definitionTemp(dir string) string {
	return filepath.Join(filepath.Dir(dir), "."+filepath.Base(dir)+".tmp-"+uuid())
}
func runAs(value any) (any, error) {
	if value == nil || value == "caller" || value == "global" {
		return value, nil
	}
	return nil, errors.New(`runAs must be "caller" or "global"`)
}
func verbatimInputs(meta *Object) ([]any, error) {
	if !meta.Has("verbatimInputs") {
		return nil, nil
	}
	values, ok := meta.Get("verbatimInputs").([]any)
	if !ok {
		return nil, errors.New("verbatimInputs must be an array of input names")
	}
	result := []any{}
	seen := map[string]bool{}
	for _, v := range values {
		s, ok := v.(string)
		if !ok || !inputName.MatchString(s) {
			return nil, errors.New("verbatimInputs must be an array of input names")
		}
		if !seen[s] {
			result = append(result, s)
			seen[s] = true
		}
	}
	return result, nil
}
func loadFolderDefinition(dir, id string) (*Object, error) {
	value, err := readDefinitionJSON(filepath.Join(dir, "playbook.json"))
	var sourceError *os.PathError
	if errors.As(err, &sourceError) && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	// Existing folder playbooks remain runnable while optional JSON is being repaired.
	meta := object(value)
	if err != nil || meta == nil {
		meta = j.New()
	}
	verbatim, err := verbatimInputs(meta)
	if err != nil {
		return nil, err
	}
	identity, err := runAs(meta.Get("runAs"))
	if err != nil {
		return nil, err
	}
	step := j.New("id", "orchestrator", "type", "orchestrator", "file", "playbook.js")
	if n, ok := definitionNumber(meta.Get("timeout")); ok && n > 0 {
		step.Set("timeout", n)
	}
	result := j.New("id", id, "name", fallback(meta.Get("name"), id), "enabled", fallback(meta.Get("enabled"), false), "schedule", meta.Get("schedule"), "cwd", fallback(meta.Get("cwd"), dir), "playbookDir", dir, "steps", []any{step})
	for _, key := range []string{"description", "tags", "statePath"} {
		if meta.Get(key) != nil {
			result.Set(key, meta.Get(key))
		}
	}
	if identity != nil {
		result.Set("runAs", identity)
	}
	if verbatim != nil {
		result.Set("verbatimInputs", verbatim)
	}
	policy, err := folderPolicy(meta.Get("schedulePolicy"), false)
	if err != nil {
		return nil, err
	}
	if policy != nil {
		result.Set("schedulePolicy", policy)
	}
	return result, nil
}
func (d definitions) resolve(id string) (string, string, error) {
	for _, choice := range []struct{ root, source string }{{d.user, "user"}, {d.core, "core"}} {
		dir := filepath.Join(choice.root, id)
		ok, err := folderPlaybook(dir)
		if err != nil {
			return "", "", err
		}
		if ok {
			return dir, choice.source, nil
		}
	}
	return "", "", nil
}
func (d definitions) entries() ([]any, error) {
	result := []any{}
	positions := map[string]int{}
	for _, choice := range []struct{ root, source string }{{d.core, "core"}, {d.user, "user"}} {
		entries, err := storage.ReadDir(choice.root)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			dir := filepath.Join(choice.root, entry.Name())
			ok, err := folderPlaybook(dir)
			if !ok && err == nil {
				continue
			}
			var value *Object
			if err == nil {
				value, err = loadFolderDefinition(dir, entry.Name())
			}
			if err != nil {
				value = j.New("id", entry.Name(), "name", entry.Name(), "enabled", false, "schedule", nil, "steps", []any{}, "invalid", true, "error", err.Error(), "source", choice.source, "playbookDir", dir)
				var sourceError *os.PathError
				if errors.As(err, &sourceError) {
					value.Set("storage", true)
				}
			}
			if index, ok := positions[entry.Name()]; ok {
				result[index] = value
			} else {
				positions[entry.Name()] = len(result)
				result = append(result, value)
			}
		}
	}
	return result, nil
}

// Copy the complete folder, including support files the editor does not display.
func copyDefinitionFolder(from, to string) error {
	info, err := storage.Lstat(from)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, err := storage.Readlink(from)
		if err != nil {
			return err
		}
		if !filepath.IsAbs(target) {
			target, err = filepath.Abs(filepath.Join(filepath.Dir(from), target))
			if err != nil {
				return err
			}
		}
		return storage.Symlink(target, to)
	}
	if info.IsDir() {
		if err := storage.Mkdir(to, info.Mode().Perm()|0700); err != nil {
			return err
		}
		entries, err := storage.ReadDir(from)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := copyDefinitionFolder(filepath.Join(from, entry.Name()), filepath.Join(to, entry.Name())); err != nil {
				return err
			}
		}
		return storage.Chmod(to, info.Mode().Perm())
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("Cannot copy non-regular playbook file %q", from)
	}
	in, err := storage.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := storage.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, info.Mode().Perm())
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	closeErr := out.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return storage.Chmod(to, info.Mode().Perm())
}
func (d definitions) userCopy(id string) (string, error) {
	dir := filepath.Join(d.user, id)
	if _, err := storage.Stat(dir); err == nil {
		return dir, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := storage.MkdirAll(d.user, 0777); err != nil {
		return "", err
	}
	core := filepath.Join(d.core, id)
	ok, err := folderPlaybook(core)
	if err != nil {
		return "", err
	}
	if !ok {
		return dir, storage.MkdirAll(dir, 0777)
	}
	temp := definitionTemp(dir)
	defer storage.RemoveAll(temp)
	if err = copyDefinitionFolder(core, temp); err == nil {
		err = storage.Rename(temp, dir)
	}
	if err != nil {
		if _, statErr := storage.Stat(dir); statErr == nil {
			return dir, nil
		}
		return "", err
	}
	return dir, nil
}
func fileInfo(dir, name, source string) *Object {
	var size int64
	if info, err := storage.Stat(filepath.Join(dir, name)); err == nil {
		size = info.Size()
	}
	return j.New("name", name, "language", fileLanguage(name), "protected", protectedFile(name), "source", source, "size", size)
}
func (d definitions) files(id string) ([]any, error) {
	dir, source, err := d.resolve(id)
	if err != nil {
		return nil, err
	}
	if dir == "" {
		return nil, fmt.Errorf("Playbook %q is not a folder-based playbook", id)
	}
	entries, err := storage.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	result := []any{}
	for _, entry := range entries {
		if entry.Type().IsRegular() && editableFile(entry.Name()) {
			result = append(result, fileInfo(dir, entry.Name(), source))
		}
	}
	return result, nil
}
func (d definitions) readFile(id, name string) (*Object, error) {
	if err := checkFilename(name); err != nil {
		return nil, err
	}
	for _, choice := range []struct{ root, source string }{{d.user, "user"}, {d.core, "core"}} {
		data, err := readDefinitionText(filepath.Join(choice.root, id, name))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		return j.New("name", name, "content", string(data), "language", fileLanguage(name), "source", choice.source), nil
	}
	return nil, fmt.Errorf("File %q not found in playbook %q", name, id)
}
func (d definitions) readMeta(id string) (*Object, error) {
	dir, _, err := d.resolve(id)
	if err != nil {
		return nil, err
	}
	if dir == "" {
		return nil, fmt.Errorf("Playbook %q is not a folder-based playbook", id)
	}
	v, err := readDefinitionJSON(filepath.Join(dir, "playbook.json"))
	if errors.Is(err, os.ErrNotExist) {
		return j.New(), nil
	}
	if err != nil {
		return nil, fmt.Errorf("playbook.json is not valid JSON (%v). Fix it in the Files tab before editing metadata.", err)
	}
	if object(v) == nil {
		return nil, errors.New("playbook.json must contain a JSON object. Fix it in the Files tab before editing metadata.")
	}
	return object(v), nil
}
func optionalMetaString(v any) any {
	if v == nil {
		return nil
	}
	return first(j.String(v))
}
func nonNegative(v any, field string) (any, error) {
	if v == nil {
		return nil, nil
	}
	n, ok := definitionNumber(v)
	if !ok || n < 0 {
		return nil, fmt.Errorf("%s must be a non-negative number", field)
	}
	return math.Floor(n), nil
}
func definitionNumber(value any) (float64, bool) {
	n, ok := value.(float64)
	if s, isString := value.(string); isString {
		var err error
		n, err = strconv.ParseFloat(text(first(s)), 64)
		ok = err == nil
	}
	return n, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}
func folderPolicy(value any, patch bool) (*Object, error) {
	v := object(value)
	if v == nil {
		return nil, nil
	}
	result := j.New()
	if patch && v.Has("staleAfterSeconds") {
		n, err := nonNegative(v.Get("staleAfterSeconds"), "staleAfterSeconds")
		if err != nil {
			return nil, err
		}
		if n != nil {
			result.Set("staleAfterSeconds", n)
		}
	} else if n, ok := definitionNumber(v.Get("staleAfterSeconds")); ok {
		result.Set("staleAfterSeconds", math.Max(0, math.Floor(n)))
	}
	if includes(text(v.Get("runWhen")), "idle", "immediate") {
		result.Set("runWhen", v.Get("runWhen"))
	}
	if n, ok := definitionNumber(v.Get("priority")); ok {
		result.Set("priority", math.Trunc(n))
	}
	if len(result.Keys()) == 0 {
		return nil, nil
	}
	return result, nil
}
func patchFolderMeta(meta, patch *Object) error {
	set := func(key string, v any) {
		if v == nil {
			meta.Del(key)
		} else {
			meta.Set(key, v)
		}
	}
	if patch.Has("name") {
		name := text(first(patch.Get("name")))
		if name == "" {
			return errors.New("name must be a non-empty string")
		}
		meta.Set("name", name)
	}
	for _, key := range []string{"description", "runAs", "cwd", "statePath", "enabled", "schedule", "tags", "timeout", "schedulePolicy"} {
		if !patch.Has(key) {
			continue
		}
		v := patch.Get(key)
		var err error
		switch key {
		case "description", "cwd", "statePath", "schedule":
			v = optionalMetaString(v)
		case "runAs":
			v, err = runAs(v)
		case "enabled":
			if _, ok := v.(bool); !ok {
				err = errors.New("enabled must be a boolean")
			}
		case "tags":
			if v != nil {
				values, ok := v.([]any)
				if !ok {
					err = errors.New("tags must be an array of strings")
				}
				for _, value := range values {
					if _, ok := value.(string); !ok {
						err = errors.New("tags must be an array of strings")
					}
				}
			}
		case "timeout":
			v, err = nonNegative(v, "timeout")
		case "schedulePolicy":
			p, e := folderPolicy(v, true)
			err = e
			if p == nil {
				v = nil
			} else {
				v = p
			}
		}
		if err != nil {
			return err
		}
		set(key, v)
	}
	return nil
}
func definitionRequest(q *Object) (any, error) {
	d := definitions{text(q.Get("corePlaybookDir")), text(q.Get("userPlaybookDir"))}
	args := array(q.Get("args"))
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	id, name := text(arg(0)), text(arg(1))
	op := text(q.Get("op"))
	// IDs always name one folder. Filenames have their own extension rules below.
	if op == "sourceHashes" {
		return sourceHashes(id, "")
	}
	if op != "list" && (id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\\x00")) {
		return nil, fmt.Errorf("Invalid playbook id %q", id)
	}
	switch op {
	case "list":
		return d.entries()
	case "isFolder":
		dir, _, err := d.resolve(id)
		return dir != "", err
	case "copy":
		return d.userCopy(id)
	case "files":
		return d.files(id)
	case "readFile":
		return d.readFile(id, name)
	case "readMeta":
		return d.readMeta(id)
	case "updateMeta":
		meta, err := d.readMeta(id)
		if err != nil {
			return nil, err
		}
		if err = patchFolderMeta(meta, object(arg(1))); err != nil {
			return nil, err
		}
		dir, err := d.userCopy(id)
		if err != nil {
			return nil, err
		}
		if err = definitionWrite(filepath.Join(dir, "playbook.json"), definitionJSON(meta)); err != nil {
			return nil, err
		}
		return loadFolderDefinition(dir, id)
	case "writeFile", "createFile", "deleteFile":
		if err := checkFilename(name); err != nil {
			return nil, err
		}
		dir, _, err := d.resolve(id)
		if err != nil {
			return nil, err
		}
		if op == "createFile" {
			if protectedFile(name) {
				return nil, fmt.Errorf("%q already exists", name)
			}
			if _, err := storage.Stat(filepath.Join(dir, name)); dir != "" && err == nil {
				return nil, fmt.Errorf("%q already exists", name)
			}
		}
		if op == "deleteFile" {
			if protectedFile(name) {
				return nil, fmt.Errorf("%q cannot be deleted", name)
			}
			if _, err := storage.Stat(filepath.Join(dir, name)); dir == "" || errors.Is(err, os.ErrNotExist) {
				return nil, fmt.Errorf("File %q not found in playbook %q", name, id)
			}
		}
		content := text(arg(2))
		if op != "deleteFile" && strings.EqualFold(name, "playbook.json") {
			if _, err := j.Decode([]byte(content)); err != nil {
				return nil, fmt.Errorf("playbook.json contains invalid JSON: %w", err)
			}
		}
		dir, err = d.userCopy(id)
		if err != nil {
			return nil, err
		}
		if op == "deleteFile" {
			path := filepath.Join(dir, name)
			if q.Get("prepareOnly") == true {
				return j.New("root", dir, "path", name, "value", nil), nil
			}
			err = storage.Unlink(path)
			if errors.Is(err, os.ErrNotExist) {
				err = nil
			}
			if err != nil {
				err = &os.PathError{Op: "unlink", Path: path, Err: err}
			}
			return nil, err
		}
		if err = definitionWrite(filepath.Join(dir, name), content); err != nil {
			return nil, err
		}
		return fileInfo(dir, name, "user"), nil
	case "create":
		if err := storage.MkdirAll(d.user, 0777); err != nil {
			return nil, err
		}
		base := id
		for suffix := 1; ; suffix++ {
			id = base
			if suffix > 1 {
				id += "-" + strconv.Itoa(suffix)
			}
			occupied := false
			for _, root := range []string{d.core, d.user} {
				_, err := storage.Lstat(filepath.Join(root, id))
				if err == nil {
					occupied = true
					break
				}
				if !errors.Is(err, os.ErrNotExist) {
					return nil, err
				}
			}
			if !occupied {
				break
			}
		}
		dir := filepath.Join(d.user, id)
		temp := definitionTemp(dir)
		defer storage.RemoveAll(temp)
		if err := storage.Mkdir(temp, 0777); err != nil {
			return nil, err
		}
		meta := j.New("name", name, "enabled", false, "schedule", nil, "cwd", "@/playbooks/artifacts/{{playbook-id}}")
		if err := definitionWrite(filepath.Join(temp, "playbook.js"), "// Add your playbook steps here.\n"); err != nil {
			return nil, err
		}
		if err := definitionWrite(filepath.Join(temp, "playbook.json"), definitionJSON(meta)); err != nil {
			return nil, err
		}
		if err := storage.Rename(temp, dir); err != nil {
			return nil, err
		}
		return loadFolderDefinition(dir, id)
	case "delete":
		user := filepath.Join(d.user, id)
		ok, err := folderPlaybook(user)
		if err != nil {
			return nil, err
		}
		if ok {
			if q.Get("prepareOnly") == true {
				return j.New("root", d.user, "path", id, "value", true), nil
			}
			return true, storage.RemoveAll(user)
		}
		ok, err = folderPlaybook(filepath.Join(d.core, id))
		if err != nil {
			return nil, err
		}
		if ok {
			return nil, fmt.Errorf("Playbook %q is core and cannot be deleted from the app", id)
		}
		if q.Get("prepareOnly") == true {
			return j.New("value", false), nil
		}
		return false, nil
	}
	return nil, fmt.Errorf("Unknown playbook definition operation %q", op)
}
