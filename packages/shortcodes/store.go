package shortcodes

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	"golang.org/x/text/encoding/unicode"
)

type Store struct{ Directory string }

func readText(path string) (string, error) {
	info, err := storage.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("Recipe must be a regular JSON file")
	}
	data, err := storage.ReadFile(path)
	if err != nil {
		return "", err
	}
	decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
	return string(decoded), err
}
func (s Store) path(name string) (string, error) {
	if _, err := RecipeName(name); err != nil {
		return "", err
	}
	return filepath.Join(s.Directory, name+".json"), nil
}
func (s Store) Read(name string) (*Object, error) {
	path, err := s.path(name)
	if err != nil {
		return nil, err
	}
	raw, err := readText(path)
	if err != nil {
		return nil, err
	}
	value, err := j.Decode([]byte(raw))
	if err != nil {
		return nil, err
	}
	recipe, err := ValidateRecipe(name, value)
	if err != nil {
		return nil, err
	}
	return j.New("recipe", recipe, "revision", records.Digest(raw)), nil
}
func (s Store) List() *Object {
	items, diagnostics := []any{}, []any{}
	entries, err := storage.ReadDir(s.Directory)
	if err != nil {
		return j.New("items", items, "errors", []any{"Cannot read shortcode directory: " + err.Error()})
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Slice(names, func(i, k int) bool { return j.CompareUTF16(names[i], names[k]) })
	for _, name := range names {
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		snapshot, err := s.Read(strings.TrimSuffix(name, ".json"))
		if err != nil {
			diagnostics = append(diagnostics, name+": "+err.Error())
		} else {
			items = append(items, snapshot)
		}
	}
	return j.New("items", items, "errors", diagnostics)
}

var historyRevision = regexp.MustCompile(`^[a-f0-9]{64}$`)

func (s Store) History(name string) ([]any, error) {
	if _, err := RecipeName(name); err != nil {
		return nil, err
	}
	entries, err := storage.ReadDir(filepath.Join(s.Directory, ".history", name))
	if os.IsNotExist(err) {
		if _, rootErr := storage.Stat(s.Directory); rootErr != nil {
			return nil, rootErr
		}
		return []any{}, nil
	}
	if err != nil {
		return nil, err
	}
	result := []any{}
	for _, entry := range entries {
		revision := strings.TrimSuffix(entry.Name(), ".json")
		if strings.HasSuffix(entry.Name(), ".json") && historyRevision.MatchString(revision) {
			result = append(result, revision)
		}
	}
	sort.Slice(result, func(i, k int) bool { return j.CompareUTF16(text(result[i]), text(result[k])) })
	return result, nil
}
func (s Store) Historical(name, revision string) (*Object, error) {
	if _, err := RecipeName(name); err != nil {
		return nil, err
	}
	if !historyRevision.MatchString(revision) {
		return nil, errors.New("Invalid recipe revision")
	}
	raw, err := readText(filepath.Join(s.Directory, ".history", name, revision+".json"))
	if err != nil {
		return nil, err
	}
	value, err := j.Decode([]byte(raw))
	if err != nil {
		return nil, err
	}
	return ValidateRecipe(name, value)
}
func optionalText(path string) (*string, error) {
	raw, err := readText(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &raw, nil
}
func revision(raw *string) string {
	if raw == nil {
		return "missing"
	}
	return records.Digest(*raw)
}

// Prepare retains exact before/after contents and the original directory identity.
// The existing hash-named history is the only archive; no additional journal or
// alternate recipe format is introduced.
func (s Store) Prepare(name string, value any, expected *string, remove bool) (*Object, error) {
	path, err := s.path(name)
	if err != nil {
		return nil, err
	}
	var after any
	if !remove {
		recipe, e := ValidateRecipe(name, value)
		if e != nil {
			return nil, e
		}
		after = string(j.Pretty(recipe)) + "\n"
		if err = storage.RealDirectory(s.Directory); err != nil {
			return nil, err
		}
		if err = storage.MkdirAll(s.Directory, 0700); err != nil {
			return nil, err
		}
	}
	identity, err := storage.SnapshotDirectory(s.Directory)
	if err != nil {
		return nil, err
	}
	before, err := optionalText(path)
	if err != nil {
		return nil, err
	}
	if expected != nil && revision(before) != *expected {
		return nil, errors.New("Recipe changed; read it again before editing")
	}
	if err := identity.Check(); err != nil {
		return nil, err
	}
	var old any
	if before != nil {
		old = *before
	}
	return j.New("directory", s.Directory, "name", name, "before", old, "after", after, "storage", j.New("path", identity.Path, "id", identity.ID)), nil
}

func Publish(plan *Object) (any, bool, error) {
	identity := object(plan.Get("storage"))
	guard := storage.DirectoryIdentity{Path: text(identity.Get("path")), ID: text(identity.Get("id"))}
	if err := guard.Check(); err != nil {
		return nil, false, err
	}
	store := Store{Directory: text(plan.Get("directory"))}
	path, err := store.path(text(plan.Get("name")))
	if err != nil {
		return nil, false, err
	}
	before, after := plan.Get("before"), plan.Get("after")
	current, err := optionalText(path)
	if err != nil {
		return nil, false, err
	}
	var currentValue any
	if current != nil {
		currentValue = *current
	}
	if currentValue != before && currentValue != after {
		return nil, false, errors.New("Recipe changed; read it again before editing")
	}
	if raw, ok := before.(string); ok {
		history := filepath.Join(store.Directory, ".history", text(plan.Get("name")))
		if err = storage.MkdirAll(history, 0700); err != nil {
			return nil, false, err
		}
		if _, err = storage.WriteFile(filepath.Join(history, records.Digest(raw)+".json"), []byte(j.UTF8(raw)), false); err != nil {
			return nil, false, err
		}
	}
	if after == nil {
		if err = storage.RemoveRegular(path, storage.Remove, func(f *os.File) error { return f.Sync() }); err != nil {
			return nil, false, err
		}
		return nil, true, nil
	}
	published := currentValue == after
	if published {
		info, e := storage.Lstat(path)
		if e != nil {
			return nil, true, e
		}
		if info.Mode().Perm() == 0600 {
			err = storage.ConfirmPublication(path)
		} else {
			published, err = storage.WriteFile(path, []byte(j.UTF8(text(after))), false)
		}
	} else {
		published, err = storage.WriteFile(path, []byte(j.UTF8(text(after))), false)
	}
	if err != nil {
		return nil, published, err
	}
	saved, err := store.Read(text(plan.Get("name")))
	if err != nil {
		return nil, true, fmt.Errorf("Saved recipe is unavailable: %w", err)
	}
	return saved, true, nil
}
