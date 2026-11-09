package helpers

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	process "github.com/aristath/go-process-runtime"
)

func TestDamagedPreparedInputsCannotBecomeSuccessfulEmptyResults(t *testing.T) {
	cases := []struct {
		name, family string
		env          map[string]string
	}{
		{"missing-entities", "references", map[string]string{"OPERATION": "allocate", "REQUEST": "{}", "COUNTS": "[]", "SETTING_REFERENCES": "[]"}},
		{"missing-entity-allocation", "references", map[string]string{"OPERATION": "allocate", "REQUEST": `{"entities":[{"id":"subject"}],"capacity":9}`, "COUNTS": "[2]", "SETTING_REFERENCES": "[]"}},
		{"missing-reference-count", "references", map[string]string{"OPERATION": "compose", "REQUEST": `{"entities":[{"id":"subject"}],"capacity":9}`, "SUBJECT_REFERENCES": `[{"id":"subject","name":"Subject","images":[{"id":"image"}]}]`, "SETTING_REFERENCES": "[]"}},
		{"missing-video-arguments", "video", map[string]string{"OPERATION": "compose", "REQUEST": "{}"}},
		{"null-image-configuration", "image", map[string]string{"OPERATION": "compose", "REQUEST": `{"args":{},"recipe":{},"pipeline":{"id":"krea2","prepare":"native:krea2","sources":{"krea2.json":"null","adapters.json":"[]","presets.json":"[]"}}}`}},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			work := t.TempDir()
			output, err := Run(t.Context(), test.family, Options{CWD: work, DefinitionDir: t.TempDir(), Env: test.env})
			if err == nil || output != "" {
				t.Fatalf("damaged input became success: %q, %v", output, err)
			}
			for _, name := range []string{"result.json", "allocation.json", "generation-request.json"} {
				if _, err := os.Stat(filepath.Join(work, name)); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("published %s after invalid input: %v", name, err)
				}
			}
		})
	}
}

func TestCancelledNativePreparationDoesNotStartWork(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	work := t.TempDir()
	output, err := Run(ctx, "video", Options{CWD: work, DefinitionDir: t.TempDir(), Env: map[string]string{"OPERATION": "prepare"}})
	if output != "" || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled preparation ran: %q %v", output, err)
	}
	entries, err := os.ReadDir(work)
	if err != nil || len(entries) != 0 {
		t.Fatal("cancelled helper changed workspace", entries, err)
	}
}

func TestMalformedFrozenSourceDoesNotEraseExistingBytes(t *testing.T) {
	work := t.TempDir()
	folder := filepath.Join(work, "pipeline")
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(folder, "prepare.py")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	output, err := Run(t.Context(), "image", Options{CWD: work, DefinitionDir: t.TempDir(), Env: map[string]string{"OPERATION": "compose", "REQUEST": `{"args":{},"pipeline":{"prepare":"prepare.py","sources":{"prepare.py":123}}}`}})
	if err == nil || output != "" {
		t.Fatal("invalid source became a successful empty script", output, err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "keep" {
		t.Fatal("existing source bytes were erased", string(data), err)
	}
}

func TestInvalidOrOverflowedPipelineOutputDoesNotBecomeSettings(t *testing.T) {
	for _, overflow := range []bool{false, true} {
		t.Run(map[bool]string{false: "null", true: "overflow"}[overflow], func(t *testing.T) {
			zero := 0
			output := "null"
			if overflow {
				output = "{}"
			}
			value, err := Run(t.Context(), "image", Options{CWD: t.TempDir(), DefinitionDir: t.TempDir(), Env: map[string]string{"OPERATION": "compose", "REQUEST": `{"args":{},"pipeline":{"prepare":"prepare.mjs","sources":{"prepare.mjs":"console.log('null')"}}}`}, Spawn: func(context.Context, process.Command) (process.Output, error) {
				return process.Output{Stdout: []byte(output), ExitCode: &zero, BufferExceeded: overflow}, nil
			}})
			if err == nil || value != "" {
				t.Fatal("invalid pipeline output became settings", value, err)
			}
		})
	}
}
