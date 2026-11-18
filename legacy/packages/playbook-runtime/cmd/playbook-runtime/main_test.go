package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestCreateWithoutUserDirectoryDoesNotWriteToWorkingDirectory(t *testing.T) {
	for _, explicitEmpty := range []bool{false, true} {
		name := "omitted"
		if explicitEmpty {
			name = "empty"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			t.Chdir(root)
			request := map[string]any{
				"domain": "definitions", "op": "create",
				"corePlaybookDir": filepath.Join(root, "bundled"),
				"args":            []any{"unexpected-working-directory-write", "Demo"},
			}
			if explicitEmpty {
				request["userPlaybookDir"] = ""
			}
			input, err := json.Marshal(map[string]any{"id": 1, "request": request})
			if err != nil {
				t.Fatal(err)
			}
			var output bytes.Buffer
			if err := run(bytes.NewReader(append(input, '\n')), &output); err != nil {
				t.Fatal(err)
			}
			var response struct {
				Reply struct {
					Value struct{ Error any }
				}
			}
			if err := json.Unmarshal(output.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatalf("request wrote into the working directory: %v, %v", entries, err)
			}
			if response.Reply.Value.Error == nil {
				t.Fatalf("expected a missing destination error: %s", output.Bytes())
			}
		})
	}
}
