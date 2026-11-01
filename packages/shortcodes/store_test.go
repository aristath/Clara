package shortcodes

import (
	"encoding/base64"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"sort"
	"testing"
)

func TestStorePredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/store.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := object(decoded)
	s := Store{Directory: t.TempDir()}
	for _, entry := range array(fixture.Get("calls")) {
		c := object(entry)
		args := array(c.Get("args"))
		var value any
		var e error
		name := ""
		if len(args) > 0 {
			name = text(args[0])
		}
		switch c.Get("method") {
		case "readRecipe":
			value, e = s.Read(name)
		case "list":
			value = s.List()
		case "history":
			value, e = s.History(name)
		case "historical":
			value, e = s.Historical(name, text(args[1]))
		case "save", "delete":
			remove := c.Get("method") == "delete"
			var expected *string
			var input any
			if !remove {
				input = args[1]
				if len(args) > 2 {
					x := text(args[2])
					expected = &x
				}
			} else if len(args) > 1 {
				x := text(args[1])
				expected = &x
			}
			plan, err := s.Prepare(name, input, expected, remove)
			e = err
			if err == nil {
				value, _, e = Publish(plan)
			}
		default:
			t.Fatalf("unknown fixture method %s", c.Get("method"))
		}
		actual := j.New("value", value)
		if e != nil {
			actual = j.New("error", e.Error())
		}
		if !j.DeepEqual(actual, c.Get("expected")) {
			t.Fatalf("%s %s: got %s expected %s", c.Get("method"), j.Encode(args), j.Encode(actual), j.Encode(c.Get("expected")))
		}
	}
	paths := []string{}
	if err := filepath.WalkDir(s.Directory, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type().IsRegular() {
			relative, e := filepath.Rel(s.Directory, path)
			if e != nil {
				return e
			}
			paths = append(paths, relative)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	sort.Strings(paths)
	files := []any{}
	for _, path := range paths {
		raw, err := os.ReadFile(filepath.Join(s.Directory, path))
		if err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(filepath.Join(s.Directory, path))
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, j.New("path", path, "data", base64.StdEncoding.EncodeToString(raw), "mode", int(info.Mode().Perm())))
	}
	if !j.DeepEqual(files, fixture.Get("files")) {
		t.Fatalf("file bytes/modes differ: got %s expected %s", j.Encode(files), j.Encode(fixture.Get("files")))
	}
}

func TestPreparedMutationWaitsForOriginalDirectory(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "recipes")
	store := Store{directory}
	value := j.New("description", "before", "has_content", false, "tool_call", "target")
	plan, err := store.Prepare("note", value, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = Publish(plan); err != nil {
		t.Fatal(err)
	}
	value.Set("description", "after")
	plan, err = store.Prepare("note", value, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	moved := filepath.Join(root, "unavailable")
	if err = os.Rename(directory, moved); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, _, err = Publish(plan); err == nil {
		t.Fatal("replacement directory accepted retained edit")
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 0 {
		t.Fatalf("replacement received writes: %v %v", entries, err)
	}
	if err = os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(moved, directory); err != nil {
		t.Fatal(err)
	}
	saved, published, err := Publish(plan)
	if err != nil || !published || object(object(saved).Get("recipe")).Get("description") != "after" {
		t.Fatalf("restored publication: %s %v %v", j.Encode(saved), published, err)
	}
	// A real conflicting edit must not be overwritten by retry reconciliation.
	value.Set("description", "retained third")
	third, err := store.Prepare("note", value, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	value.Set("description", "external fourth")
	external, err := store.Prepare("note", value, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = Publish(external); err != nil {
		t.Fatal(err)
	}
	if _, _, err = Publish(third); err == nil {
		t.Fatal("conflicting external edit overwritten")
	}
}

func TestUnavailableRecipeDirectoryIsNotAnEmptyInventoryOrSuccessfulDelete(t *testing.T) {
	store := Store{filepath.Join(t.TempDir(), "unavailable")}
	listed := store.List()
	if len(array(listed.Get("errors"))) == 0 {
		t.Fatal("missing directory reported as authoritative empty list")
	}
	if _, err := store.History("note"); err == nil {
		t.Fatal("missing directory reported as authoritative empty history")
	}
	if _, err := store.Prepare("note", nil, nil, true); err == nil {
		t.Fatal("missing directory reported as successful deletion")
	}
	if err := os.Mkdir(store.Directory, 0700); err != nil {
		t.Fatal(err)
	}
	if history, err := store.History("note"); err != nil || len(history) != 0 {
		t.Fatalf("healthy empty history: %v %v", history, err)
	}
	plan, err := store.Prepare("note", nil, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = Publish(plan); err != nil {
		t.Fatal(err)
	}
}
