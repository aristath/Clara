package domains

import (
	"errors"
	"os"

	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func generationInputFixture(t *testing.T) (*j.Object, *j.Object) {
	t.Helper()
	data, err := os.ReadFile("testdata/generation-inputs.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	definition, err := toolInvocationResult(h.toolRegistry(j.New("op", "definition", "name", "generate_video", "user", "user-1")))
	if err != nil {
		t.Fatal(err)
	}
	health := j.New("models", j.New("minimax-h3", j.New("ready", true), "wan-remix", j.New("ready", true)))
	catalog := generationCatalog(objectValue(j.Clone(fixture.Get("image"))), objectValue(j.Clone(fixture.Get("video"))), toolProperties(objectValue(definition)), health, true)
	return fixture, catalog
}

func TestGenerationArgumentsNormalizeEquivalentSchemaValuesWithoutChangingInput(t *testing.T) {
	_, catalog := generationInputFixture(t)
	input := j.New("requestId", "00000000-0000-0000-0000-000000000001", "kind", "image", "model", "sketch", "prompt", "Scene", "parameters", j.New("width", "128"))
	before := string(j.Encode(input))
	name, args, err := generationArguments(input, catalog, func(string) (*j.Object, error) { t.Fatal("Text-only image read an asset"); return nil, nil })
	if err != nil || name != "generate_image" || !j.DeepEqual(args, j.New("model", "sketch", "prompt", "Scene", "width", float64(128))) || string(j.Encode(input)) != before {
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

func TestGenerationReferenceSelectsEditingToolAndPreservesSource(t *testing.T) {
	_, catalog := generationInputFixture(t)
	input := j.New("requestId", "00000000-0000-0000-0000-000000000003", "kind", "image", "model", "sketch", "prompt", "Make the vase blue", "parameters", j.New(), "references", j.New("images", []any{"source"}))
	before := string(j.Encode(input))
	name, args, err := generationArguments(input, catalog, func(id string) (*j.Object, error) {
		if id != "source" {
			t.Fatal(id)
		}
		return j.New("mimeType", "image/png"), nil
	})
	if err != nil || name != "edit_image" || args.Get("input_path") != "source" || args.Get("instruction") != "Make the vase blue" || args.Has("prompt") || string(j.Encode(input)) != before {
		t.Fatal(name, args, err)
	}
}
