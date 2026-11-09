package domains

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestImageCatalogMatchesTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/image-catalog-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "67874fb5a9507f6520112388a827fd5149c5c8c7" || fixture.Get("node") != "v24.22.2" || len(values(fixture.Get("cases"))) != 13 {
		t.Fatal("Changed predecessor capture provenance")
	}
	for _, value := range values(fixture.Get("cases")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("name")), func(t *testing.T) {
			files := objectValue(row.Get("files"))
			actual, err := imageRecipe(func(name string) (any, error) {
				if !files.Has(name) {
					return nil, fmt.Errorf("Missing %s", name)
				}
				return j.Decode([]byte(stringValue(files.Get(name))))
			})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(plainMedia(actual), plainMedia(row.Get("result"))) {
				t.Fatalf("native %s\npredecessor %s", j.Encode(actual), j.Encode(row.Get("result")))
			}
		})
	}
}

func TestVideoRecipeMatchesTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/video-recipe-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "67874fb5a9507f6520112388a827fd5149c5c8c7" || fixture.Get("node") != "v24.22.2" || len(values(fixture.Get("cases"))) != 3 {
		t.Fatal("Changed predecessor capture provenance")
	}
	for _, value := range values(fixture.Get("cases")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("name")), func(t *testing.T) {
			root := t.TempDir()
			directory := filepath.Join(root, "playbooks/generate-clara-video")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "recipe.json"), []byte(stringValue(row.Get("source"))), 0600); err != nil {
				t.Fatal(err)
			}
			h := New(root, root, "user-1", nil)
			defer h.Close()
			actual, err := h.videoRecipe()
			if row.Has("error") {
				if err == nil || err.Error() != row.Get("error") {
					t.Fatal(actual, err, row.Get("error"))
				}
				return
			}
			if err != nil || !reflect.DeepEqual(plainMedia(actual), plainMedia(row.Get("result"))) {
				t.Fatalf("native %s; error %v; predecessor %s", j.Encode(actual), err, j.Encode(row.Get("result")))
			}
		})
	}
}
