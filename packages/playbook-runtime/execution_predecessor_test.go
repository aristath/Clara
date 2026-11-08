package playbooks

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// These are the actual TS predecessor's captured traces used by
// execution-predecessor.test.ts. Capabilities supply only their recorded tokens
// and outcomes; RunExecution must produce every start, branch, loop, completion
// and terminal event itself. Core tests separately exercise real capabilities.
func TestExecutionHostMatchesActualTSControlFlowTraces(t *testing.T) {
	raw, err := os.ReadFile("testdata/execution-events-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	cases := array(object(decoded).Get("cases"))
	if len(cases) != 23 {
		t.Fatal("actual TS control-flow fixture coverage changed", len(cases))
	}
	for _, value := range cases {
		row := object(value)
		scenario := object(row.Get("scenario"))
		t.Run(text(scenario.Get("name")), func(t *testing.T) {
			cwd := t.TempDir()
			files := object(scenario.Get("files"))
			for _, name := range files.Keys() {
				path := filepath.Join(cwd, name)
				if err := storage.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(text(files.Get(name))), 0600); err != nil {
					t.Fatal(err)
				}
			}
			resume := j.New()
			for _, value := range array(scenario.Get("resume")) {
				pair := array(value)
				resume.Set(text(pair[0]), pair[1])
			}
			input := j.New("steps", scenario.Get("steps"), "outputs", scenario.Get("initial"), "resume", resume, "cwd", cwd)
			if durable := object(scenario.Get("durable")); durable != nil {
				path := filepath.Join(cwd, "state.json")
				if err := os.WriteFile(path, j.Encode(durable), 0600); err != nil {
					t.Fatal(err)
				}
				input.Set("statePath", path)
			}
			golden, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(row.Get("events"))), "WORK", cwd)))
			if err != nil {
				t.Fatal(err)
			}
			events := []any{}
			err = RunExecution(t.Context(), t.Context(), input, ExecutionHost{
				Emit: func(event *Object) error { events = append(events, cloneObject(event)); return nil },
				Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
					if call.Get("operation") == "loop-source" {
						path := strings.ReplaceAll(text(object(call.Get("input")).Get("path")), "PLAYBOOK_CWD", cwd)
						if !filepath.IsAbs(path) {
							path = filepath.Join(cwd, path)
						}
						data, err := storage.ReadFile(path)
						return string(data), err
					}
					started, tokens := false, ""
					call.Set("dispatched", true)
					for _, value := range array(golden) {
						event := object(value)
						if text(event.Get("loopPath")) != text(call.Get("path")) {
							continue
						}
						if event.Get("type") == "node:start" && event.Get("id") == step.Get("id") {
							started = true
						}
						if !started {
							continue
						}
						if event.Get("type") == "node:token" {
							tokens += text(event.Get("text"))
							if err := emit(cloneObject(event)); err != nil {
								return "", err
							}
						}
						if event.Get("id") != step.Get("id") {
							continue
						}
						if event.Get("type") == "node:error" {
							return "", errors.New(text(event.Get("error")))
						}
						if event.Get("type") == "node:complete" {
							if call.Get("operation") == "condition" {
								return tokens, nil
							}
							return text(event.Get("output")), nil
						}
					}
					return "", fmt.Errorf("Unexpected capability call %s at %s", step.Get("id"), call.Get("path"))
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			actual, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(events)), cwd, "WORK")))
			if err != nil {
				t.Fatal(err)
			}
			want := j.Clone(row.Get("events"))
			if scenario.Get("parallel") == true {
				byScope := func(events []any) {
					sort.SliceStable(events, func(i, k int) bool {
						return text(object(events[i]).Get("loopPath")) < text(object(events[k]).Get("loopPath"))
					})
				}
				byScope(array(actual))
				byScope(array(want))
				complete := -1
				for i, value := range events {
					event := object(value)
					if event.Get("type") == "node:complete" && event.Get("id") == "each" {
						complete = i
					}
					if event.Get("loopPath") != nil && complete >= 0 {
						t.Fatal("parallel loop completed before an admitted child settled")
					}
				}
			}
			if !j.DeepEqual(actual, want) {
				t.Fatalf("TS control flow changed\nactual=%s\nexpected=%s", j.Encode(actual), j.Encode(want))
			}
		})
	}
}
