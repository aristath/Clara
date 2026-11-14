package helpers

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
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
