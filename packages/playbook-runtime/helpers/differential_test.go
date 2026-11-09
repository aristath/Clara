package helpers

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aristath/go-playbook-runtime/javascript"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Compare native Krea directly with the pinned script, so image preparation tests
// cannot accidentally qualify only the retained custom-JavaScript executor.
func TestNativeKreaMatchesOriginalPreparationAndSnapshot(t *testing.T) {
	data, err := os.ReadFile("../javascript/testdata/helpers-node.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			Name string
			Env  map[string]string
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	sourcesData, err := os.ReadFile("../javascript/testdata/helpers-node-sources.json")
	if err != nil {
		t.Fatal(err)
	}
	var frozen struct{ Files map[string]string }
	if err := json.Unmarshal(sourcesData, &frozen); err != nil {
		t.Fatal(err)
	}
	var original string
	for _, test := range fixture.Cases {
		if test.Name == "image-compose-recursive-js" {
			original = test.Env["REQUEST"]
		}
	}
	if original == "" {
		t.Fatal("Missing original image request")
	}
	cases := []struct {
		name     string
		args     *j.Object
		snapshot bool
		source   any
	}{
		{"defaults", j.New("prompt", "Scene"), false, nil},
		{"disabled-adapters", j.New("prompt", "Scene", "adapters", []any{}), false, nil},
		{"zero-strength", j.New("prompt", "Scene", "adapters", []any{j.New("id", "retroanime", "strength", 0)}), false, nil},
		{"preset-strength", j.New("prompt", "Scene", "presets", []any{j.New("id", "watercolor", "strength", "3.5")}), false, nil},
		{"ordered-presets", j.New("prompt", "Scene", "presets", []any{"cel-anime", "watercolor", "cel-anime"}), true, nil},
		{"numeric-spellings", j.New("prompt", "Scene", "steps", "0x10", "width", "960", "seed", "9007199254740991"), false, nil},
		{"scalar-catalog-triggers", j.New("prompt", "Scene"), false, nil},
		{"null-model-restriction", j.New("prompt", "Scene"), false, nil},
		{"null-adapters-model-default", j.New("prompt", "Scene", "adapters", nil), false, nil},
		{"explicit-null-strength", j.New("prompt", "Scene", "adapters", []any{j.New("id", "retroanime", "strength", nil)}), false, nil},
		{"invalid-negative-strength", j.New("prompt", "Scene", "adapters", []any{j.New("id", "retroanime", "strength", -1)}), false, nil},
		{"edit-numeric-dimensions", j.New("instruction", "Shirt", "input_path", "owned", "adapters", []any{}), false, j.New("path", "/owned.png", "width", "1800", "height", "1200")},
		{"edit-size", j.New("instruction", "Shirt α🐾", "input_path", "owned", "adapters", []any{}), false, j.New("path", "/owned.png", "width", 1800, "height", 1200)},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			requestValue, err := j.Decode([]byte(original))
			if err != nil {
				t.Fatal(err)
			}
			request := requestValue.(*j.Object)
			sources := request.Get("pipeline").(*j.Object).Get("sources").(*j.Object)
			for _, name := range []string{"adapters.json", "presets.json", "krea2.json"} {
				sources.Set(name, frozen.Files["generate-clara-image/"+name])
			}
			if test.name == "scalar-catalog-triggers" {
				v, err := j.Decode([]byte(sources.Get("adapters.json").(string)))
				if err != nil {
					t.Fatal(err)
				}
				for _, v := range v.([]any) {
					entry := v.(*j.Object)
					if entry.Get("id") == "softwatercolor" {
						entry.Set("triggers", "Scalar trigger")
					}
				}
				sources.Set("adapters.json", string(j.Encode(v)))
			}
			if test.name == "null-model-restriction" {
				v, err := j.Decode([]byte(sources.Get("adapters.json").(string)))
				if err != nil {
					t.Fatal(err)
				}
				v.([]any)[0].(*j.Object).Set("models", nil)
				sources.Set("adapters.json", string(j.Encode(v)))
			}
			request.Set("args", test.args)
			if test.source != nil {
				request.Set("operation", "edit")
			}
			// Exercise null coalescing with an actual model-specific default.
			if test.name == "null-adapters-model-default" {
				recipe := request.Get("recipe").(*j.Object)
				recipe.Get("models").(*j.Object).Get("krea").(*j.Object).Set("adapters", []any{j.New("id", "darkbrush", "strength", .6)})
			}
			env := map[string]string{"REQUEST": string(j.Encode(request)), "IMAGE_SOURCE": string(j.Encode(test.source)), "RUN_ID": "native-proof"}
			if test.snapshot {
				env["OPERATION"] = "snapshot"
			}
			compareOriginal(t, "krea2", "generate-clara-image/krea2.mjs", env, nil)
		})
	}
}

func TestNativeReferenceOrderAndSelectionWhitespaceMatchOriginal(t *testing.T) {
	t.Run("numeric-image-identities-retain-insertion-order", func(t *testing.T) {
		request := j.New("prompt", "Scene", "instructions", "Style", "entities", []any{j.New("id", "test")}, "capacity", 9, "style", "clara-anime")
		subjects := []any{j.New("id", "test", "name", "Test", "kind", "human", "requestedNames", []any{"Test"}, "count", 2, "images", []any{j.New("id", "10"), j.New("id", "2")})}
		compareOriginal(t, "references", "generation-references/files.mjs", map[string]string{"OPERATION": "compose", "REQUEST": string(j.Encode(request)), "SUBJECT_REFERENCES": string(j.Encode(subjects)), "SETTING_REFERENCES": `[{"id":"1"}]`}, nil)
	})
	t.Run("absent-count-does-not-accept-an-empty-selection", func(t *testing.T) {
		compareOriginal(t, "identity", "identity-seeds/files.mjs", map[string]string{"OPERATION": "read-selection"}, map[string]string{"available-images.json": "[]", "selected-image-ids.json": "[]"})
	})
	t.Run("unicode-label-whitespace", func(t *testing.T) {
		compareOriginal(t, "identity", "identity-seeds/files.mjs", map[string]string{"OPERATION": "read-selection", "COUNT": "2"}, map[string]string{"available-images.json": `[{"id":"a","description":"A"},{"id":"b","description":"B"},{"id":"c","description":"C"}]`, "selection-response.txt": "REF\u00a03, REF\u20031"})
	})
}

func compareOriginal(t *testing.T, family, script string, env, files map[string]string, edits ...func(string)) {
	t.Helper()
	data, err := os.ReadFile("../javascript/testdata/helpers-node-sources.json")
	if err != nil {
		t.Fatal(err)
	}
	var frozen struct{ Files map[string]string }
	if err := json.Unmarshal(data, &frozen); err != nil {
		t.Fatal(err)
	}
	definitions := t.TempDir()
	for name, source := range frozen.Files {
		path := filepath.Join(definitions, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, edit := range edits {
		edit(filepath.Dir(filepath.Join(definitions, script)))
	}
	run := func(native bool) (string, error) {
		work := t.TempDir()
		for name, source := range files {
			if err := os.WriteFile(filepath.Join(work, name), []byte(source), 0600); err != nil {
				t.Fatal(err)
			}
		}
		localEnv := map[string]string{}
		for k, v := range env {
			localEnv[k] = v
		}
		if env["OPERATION"] == "snapshot" {
			localEnv["REQUEST_FILE"] = filepath.Join(work, "request.json")
			if err := os.WriteFile(localEnv["REQUEST_FILE"], []byte(env["REQUEST"]), 0600); err != nil {
				t.Fatal(err)
			}
		}
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if native {
			options := Options{DefinitionDir: filepath.Dir(filepath.Join(definitions, script)), CWD: work, Env: localEnv}
			if family == "krea2" {
				value, err := j.Decode([]byte(localEnv["REQUEST"]))
				if err != nil {
					return "", err
				}
				h := helper{Options: options}
				value, err = h.prepareKrea2(object(value), localEnv["OPERATION"] == "snapshot")
				return string(j.Encode(value)), err
			}
			return Run(ctx, family, options)
		}
		var out strings.Builder
		err := javascript.Run(ctx, javascript.Options{Filename: filepath.Join(definitions, script), CWD: work, Env: localEnv, Module: true, Output: func(stream, text string) {
			if stream == "stdout" {
				out.WriteString(text)
			}
		}})
		return out.String(), err
	}
	expected, wantErr := run(false)
	actual, gotErr := run(true)
	if (wantErr == nil) != (gotErr == nil) || (wantErr != nil && wantErr.Error() != gotErr.Error()) {
		t.Fatalf("native error %v; original %v", gotErr, wantErr)
	}
	if wantErr == nil && expected != actual {
		t.Fatalf("native %s\noriginal %s", actual, expected)
	}
}

func TestVideoEditableNumericBoundsMatchOriginal(t *testing.T) {
	compareOriginal(t, "video", "generate-clara-video/files.mjs", map[string]string{"OPERATION": "prepare", "prompt": "Scene", "seed": "7"}, nil, func(dir string) {
		path := filepath.Join(dir, "tools.json")
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		value, err := j.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		schema := value.(*j.Object).Get("generate_video").(*j.Object).Get("function").(*j.Object).Get("parameters").(*j.Object).Get("properties").(*j.Object)
		width := schema.Get("width").(*j.Object)
		width.Set("minimum", "64")
		width.Set("maximum", "4096")
		width.Set("enum", nil)
		if err := os.WriteFile(path, j.Encode(value), 0600); err != nil {
			t.Fatal(err)
		}
	})
}

func TestVideoScalarStyleTriggersMatchOriginal(t *testing.T) {
	data, err := os.ReadFile("../javascript/testdata/helpers-node.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			Name string
			Env  map[string]string
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	var env map[string]string
	for _, test := range fixture.Cases {
		if test.Name == "video-compose" {
			env = test.Env
		}
	}
	if env == nil {
		t.Fatal("Missing original video request")
	}
	env["VIDEO_SOURCE"] = `{"tool":"generate_image","asset_id":"source","styles":[{"id":"watercolor","strength":1,"triggers":"Scalar trigger"}]}`
	compareOriginal(t, "video", "generate-clara-video/files.mjs", env, nil)
}
