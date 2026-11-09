package domains

import (
	"errors"
	"os"
	"reflect"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func generationInputFixture(t *testing.T) (*j.Object, *j.Object) {
	t.Helper()
	data, err := os.ReadFile("testdata/generation-input-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "67874fb5a9507f6520112388a827fd5149c5c8c7" || fixture.Get("node") != "v24.22.2" || len(values(fixture.Get("cases"))) != 40 {
		t.Fatal("Changed generation request admission capture provenance")
	}
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	definition, err := toolInvocationResult(h.toolRegistry(j.New("op", "definition", "name", "generate_video", "user", "user-1")))
	if err != nil {
		t.Fatal(err)
	}
	health := j.New("models", j.New("minimax-h3", j.New("ready", true), "wan-remix", j.New("ready", true)))
	catalog := generationCatalog(objectValue(j.Clone(fixture.Get("image"))), objectValue(j.Clone(fixture.Get("video"))), toolProperties(objectValue(definition)), health, j.New(), true)
	return fixture, catalog
}

func TestGenerationArgumentsMatchIndependentTypeScriptAdmission(t *testing.T) {
	fixture, catalog := generationInputFixture(t)
	for _, value := range values(fixture.Get("cases")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("name")), func(t *testing.T) {
			name, args, err := generationArguments(objectValue(row.Get("input")), catalog, func(id string) (*j.Object, error) {
				return objectValue(objectValue(fixture.Get("assets")).Get(id)), nil
			})
			if row.Has("error") {
				if err == nil || err.Error() != row.Get("error") {
					t.Fatal("Admission failure changed", err, row.Get("error"))
				}
				return
			}
			expected := objectValue(row.Get("enqueued"))
			if err != nil || name != expected.Get("name") || !reflect.DeepEqual(plainMedia(args), plainMedia(expected.Get("args"))) {
				t.Fatal("Frozen generation request changed", name, string(j.Encode(args)), err, string(j.Encode(expected.Get("args"))))
			}
		})
	}
}

func TestGenerationArgumentsNormalizeEquivalentSchemaValuesWithoutChangingInput(t *testing.T) {
	_, catalog := generationInputFixture(t)
	input := j.New("requestId", "00000000-0000-0000-0000-000000000001", "kind", "image", "model", "krea", "prompt", "Scene", "parameters", j.New("width", "128"))
	before := string(j.Encode(input))
	name, args, err := generationArguments(input, catalog, func(string) (*j.Object, error) { t.Fatal("Text-only image read an asset"); return nil, nil })
	if err != nil || name != "generate_image" || !j.DeepEqual(args, j.New("model", "krea", "prompt", "Scene", "width", float64(128))) || string(j.Encode(input)) != before {
		t.Fatal(name, string(j.Encode(args)), err, string(j.Encode(input)))
	}
}

func TestGenerationArgumentsKeepUnavailableReferenceAsRecoveryFailure(t *testing.T) {
	_, catalog := generationInputFixture(t)
	input := j.New("requestId", "00000000-0000-0000-0000-000000000001", "kind", "video", "model", "minimax-h3", "prompt", "Scene", "parameters", j.New(), "references", j.New("images", []any{"known"}))
	_, _, err := generationArguments(input, catalog, func(string) (*j.Object, error) {
		return nil, conversations.JobStorageUnavailable("Original reference catalog needs repair")
	})
	var unavailable *conversations.JobStorageError
	if !errors.As(err, &unavailable) {
		t.Fatal("Unavailable reference became missing or a new empty request", err)
	}
}
