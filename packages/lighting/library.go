package lighting

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
)

type Library struct {
	Path  string
	State *j.Object
	write func(string, []byte, bool) (bool, error)
}

func (l *Library) knownFile(name string) bool {
	for _, file := range array(l.State.Get("files")) {
		if file == name {
			return true
		}
	}
	return false
}
func (l *Library) observeFile(name string) {
	if !l.knownFile(name) {
		l.State.Set("files", append(array(l.State.Get("files")), name))
	}
}

func NewLibrary(path string, state *j.Object) *Library {
	return &Library{Path: path, State: state, write: storage.WriteFile}
}
func (l *Library) check() error {
	if l.Path == "" {
		return fmt.Errorf("Lighting animation directory is required")
	}
	path, err := filepath.Abs(l.Path)
	if err != nil {
		return err
	}
	target, err := storage.CanonicalWritePath(path)
	if err != nil {
		return err
	}
	if l.State == nil {
		l.State = j.New("path", path, "target", target, "known", false, "files", []any{})
	} else {
		if l.State.Get("path") != path || l.State.Get("target") != target {
			return fmt.Errorf("Animation storage changed; restore its original directory before retrying")
		}
		if d := object(l.State.Get("directory")); d != nil {
			if err := (&storage.DirectoryIdentity{Path: text(d.Get("path")), ID: text(d.Get("id"))}).Check(); err != nil {
				return err
			}
		}
	}
	for directory := target; ; directory = filepath.Dir(directory) {
		d, err := storage.SnapshotDirectory(directory)
		if err == nil {
			l.State.Set("directory", j.New("path", d.Path, "id", d.ID))
			return nil
		}
		if !os.IsNotExist(err) || directory == filepath.Dir(directory) {
			return err
		}
	}
}
func readAnimation(data []byte) (animation Animation, err error) {
	defer func() {
		if p := recover(); p != nil {
			if input, ok := p.(inputError); ok {
				err = input
			} else {
				panic(p)
			}
		}
	}()
	value, err := j.Decode(data)
	if err != nil {
		return animation, err
	}
	return parseAnimation(value), nil
}
func (l *Library) List() (*j.Object, error) {
	if err := l.check(); err != nil {
		return nil, err
	}
	values := j.New()
	for _, a := range builtins() {
		values.Set(a.Name, a.value().Merge(j.New("source", "builtin")))
	}
	entries, err := storage.ReadDir(text(l.State.Get("target")))
	if err != nil {
		if os.IsNotExist(err) && l.State.Get("known") != true {
			return j.New("animations", values.Values(), "diagnostics", []any{}), nil
		}
		return nil, fmt.Errorf("Animation library is unavailable; restore it before retrying: %w", err)
	}
	l.State.Set("known", true)
	diagnostics := []any{}
	unavailable := map[string]bool{}
	seen := map[string]bool{}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		seen[entry.Name()] = true
		l.observeFile(entry.Name())
		path := filepath.Join(text(l.State.Get("target")), entry.Name())
		data, err := storage.ReadRegularFile(path)
		var animation Animation
		if err == nil {
			animation, err = readAnimation(data)
		}
		if err != nil {
			name := strings.TrimSuffix(entry.Name(), ".json")
			unavailable[name] = true
			diagnostics = append(diagnostics, j.New("file", entry.Name(), "name", name, "error", fmt.Sprintf("Saved LED animation is unavailable; repair %s: %v", entry.Name(), err)))
			continue
		}
		values.Set(animation.Name, animation.value().Merge(j.New("source", "saved")))
	}
	for _, file := range array(l.State.Get("files")) {
		filename := text(file)
		if seen[filename] {
			continue
		}
		name := strings.TrimSuffix(filename, ".json")
		unavailable[name] = true
		diagnostics = append(diagnostics, j.New("file", filename, "name", name, "error", fmt.Sprintf("Saved LED animation is unavailable; restore %s before retrying", filename)))
	}
	for name := range unavailable {
		if object(values.Get(name)).Get("source") == "builtin" {
			values.Del(name)
		}
	}
	if err := l.check(); err != nil {
		return nil, err
	}
	return j.New("animations", values.Values(), "diagnostics", diagnostics), nil
}
func (l *Library) Get(name string) (*j.Object, error) {
	listed, err := l.List()
	if err != nil {
		return nil, err
	}
	for _, value := range array(listed.Get("animations")) {
		if object(value).Get("name") == name {
			return object(value), nil
		}
	}
	for _, value := range array(listed.Get("diagnostics")) {
		d := object(value)
		if d.Get("name") == name {
			return nil, errors.New(text(d.Get("error")))
		}
	}
	return nil, fmt.Errorf("Unknown LED animation: %s", name)
}
func (l *Library) Prepare(value any) (*j.Object, error) {
	animation := parseAnimation(value)
	if err := l.check(); err != nil {
		return nil, err
	}
	target := text(l.State.Get("target"))
	_, err := storage.Lstat(target)
	if err != nil && (!os.IsNotExist(err) || l.State.Get("known") == true) {
		return nil, fmt.Errorf("Animation library is unavailable; restore it before retrying: %w", err)
	}
	if err == nil {
		l.State.Set("known", true)
	}
	path := filepath.Join(target, animation.Name+".json")
	data, err := storage.ReadRegularFile(path)
	var before any
	if err == nil {
		before = base64.StdEncoding.EncodeToString(data)
		l.observeFile(animation.Name + ".json")
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	if err := storage.MkdirAllDurable(target, 0700, (*os.File).Sync); err != nil {
		return nil, err
	}
	if err := l.check(); err != nil {
		return nil, err
	}
	l.State.Set("known", true)
	return j.New("state", j.Clone(l.State), "path", path, "before", before, "after", string(j.Pretty(animation.value()))+"\n", "result", animation.value()), nil
}
func (l *Library) Publish(plan *j.Object) (result any, published bool, err error) {
	if plan == nil {
		return nil, false, fmt.Errorf("A prepared animation save is required")
	}
	expected := object(j.Clone(plan.Get("state")))
	if expected == nil {
		return nil, false, fmt.Errorf("Prepared animation storage identity is required")
	}
	preparedKnown := false
	for _, file := range array(expected.Get("files")) {
		if file == text(object(plan.Get("result")).Get("name"))+".json" {
			preparedKnown = true
		}
	}
	if l.State != nil {
		if l.State.Get("path") != expected.Get("path") || l.State.Get("target") != expected.Get("target") {
			return nil, false, fmt.Errorf("Prepared animation belongs to another library")
		}
		if l.State.Get("known") == true {
			expected.Set("known", true)
		}
		previous := l.State
		l.State = expected
		for _, file := range array(previous.Get("files")) {
			l.observeFile(text(file))
		}
	}
	l.State = expected
	if err = l.check(); err != nil {
		return nil, false, err
	}
	path := text(plan.Get("path"))
	name := text(object(plan.Get("result")).Get("name"))
	if !namePattern.MatchString(name) || path != filepath.Join(text(l.State.Get("target")), name+".json") {
		return nil, false, fmt.Errorf("Invalid prepared animation path")
	}
	if object(l.State.Get("directory")).Get("path") != l.State.Get("target") {
		return nil, false, fmt.Errorf("Prepared animation library identity is required")
	}
	data, readErr := storage.ReadRegularFile(path)
	if readErr != nil && !os.IsNotExist(readErr) {
		return nil, false, readErr
	}
	if os.IsNotExist(readErr) && l.knownFile(name+".json") && !preparedKnown {
		return nil, false, fmt.Errorf("Saved animation is unavailable; restore it before retrying: %w", readErr)
	}
	after := []byte(text(plan.Get("after")))
	if readErr == nil && bytes.Equal(data, after) {
		l.observeFile(name + ".json")
		return plan.Get("result"), true, storage.ConfirmPublication(path)
	}
	if plan.Get("before") != nil {
		original, e := base64.StdEncoding.DecodeString(text(plan.Get("before")))
		if e != nil {
			return nil, false, e
		}
		if readErr != nil {
			return nil, false, fmt.Errorf("Saved animation is unavailable; restore it before retrying: %w", readErr)
		}
		if !bytes.Equal(data, original) {
			return nil, false, inputError("The saved animation changed. Reload it before saving.")
		}
	} else if readErr == nil {
		return nil, false, inputError("The saved animation changed. Reload it before saving.")
	}
	if err = l.check(); err != nil {
		return nil, false, err
	}
	published, err = l.write(path, after, false)
	if published {
		l.observeFile(name + ".json")
	}
	return plan.Get("result"), published, err
}
