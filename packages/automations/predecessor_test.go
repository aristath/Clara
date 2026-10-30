package automations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPredecessorTraceAndExactFiles(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(decoded)
	root := t.TempDir()
	engine := NewEngine()
	defer engine.Close()
	original := uuid
	next := 1
	uuid = func() string { id := fmt.Sprintf("00000000-0000-4000-8000-%012d", next); next++; return id }
	defer func() { uuid = original }()
	for i, value := range arr(fixture.Get("cases")) {
		row := obj(value)
		q := obj(row.Get("request")).Copy()
		q.Set("directory", root)
		q.Set("calendarConfig", "../../data/calendar.json")
		actual, e := engine.Run(q)
		if row.Has("error") {
			if e == nil || e.Error() != text(row.Get("error")) {
				t.Fatalf("case %d %s: error %v, want %s", i, j.Encode(q), e, j.Encode(row.Get("error")))
			}
		} else {
			if e != nil {
				t.Fatalf("case %d %s: %v", i, j.Encode(q), e)
			}
			normalized, _ := j.Decode(j.Encode(actual))
			got, _ := canonical(normalized)
			want, _ := canonical(row.Get("value"))
			if got != want {
				t.Fatalf("case %d %s:\n got %s\nwant %s", i, j.Encode(q), j.Encode(actual), j.Encode(row.Get("value")))
			}
		}
	}
	engine.Close()
	files := newObject()
	err = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if relative == "writer.json" || strings.HasSuffix(relative, ".tmp") {
			return nil
		}
		bytes, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files.Set(filepath.ToSlash(relative), string(bytes))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	expected := obj(fixture.Get("disk"))
	if len(files.Keys()) != len(expected.Keys()) {
		t.Fatalf("file inventory changed: got %d want %d", len(files.Keys()), len(expected.Keys()))
	}
	for _, path := range expected.Keys() {
		if files.Get(path) != expected.Get(path) {
			t.Fatalf("file %s:\n got %s\nwant %s", path, files.Get(path), expected.Get(path))
		}
	}
}
