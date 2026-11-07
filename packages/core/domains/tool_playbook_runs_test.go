package domains

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestManualPlaybookToolKeepsExplicitRunIdentity(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	input := j.New("callId", "manual-replay", "pathsPrepared", true, "parentJobId", "existing-manual-run")
	reply := h.InvokeTool(context.Background(), "user-1", "run_playbook", j.New("playbook_id", "identity-seeds"), input)
	effect := objectValue(objectValue(reply.Get("next")).Get("effect"))
	if effect.Get("kind") != "playbook-run" || effect.Get("runId") != "existing-manual-run" {
		t.Fatal("Manual replay lost the predecessor's explicit run identity", string(j.Encode(reply)))
	}
}

func TestPlaybookToolsMatchActualTypeScript(t *testing.T) {
	bytes, err := os.ReadFile("testdata/playbook-tools-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	app, _ := filepath.Abs("../../..")
	for _, value := range values(fixture.Get("captures")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			for _, value := range values(fixture.Get("definitions")) {
				definition := objectValue(value)
				directory := filepath.Join(root, "playbooks", stringValue(definition.Get("id")))
				if err := os.MkdirAll(directory, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(definition), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(directory, "playbook.js"), []byte("// Controlled M4 execution is below this boundary.\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(root, app, "user-1", nil)
			defer h.Close()
			if _, err := h.media.Publish(filepath.Join(root, "users/user-1/assets"), strings.NewReader("owned"), media.Record{"id": "owned", "filename": "owned.png", "mimeType": "image/png", "source": "tool"}, 1000); err != nil {
				t.Fatal(err)
			}
			name := stringValue(row.Get("name"))
			args := row.Get("args")
			if row.Get("mode") == "registry" {
				normalized := h.toolRegistry(j.New("op", "prepare", "name", name, "args", args, "user", "user-1"))
				if normalized.Get("error") != nil {
					t.Fatal(string(j.Encode(normalized)))
				}
				args = normalized.Get("result")
			}
			ctx, cancel := context.WithCancelCause(context.Background())
			defer cancel(nil)
			if row.Get("aborted") == true {
				cancel(errors.New("Controlled cancellation"))
			}
			q := j.New("op", name, "args", args, "context", row.Get("context"), "callId", row.Get("label"), "toolInvocation", j.New("name", name, "user", "user-1"))
			reply := h.beginPlaybookTool(ctx, q)
			effects := 0
			for range 12 {
				frame := objectValue(reply.Get("next"))
				if frame.Get("completed") != nil {
					break
				}
				if reply.Get("error") != nil {
					t.Fatal("Unexpected pending failure", string(j.Encode(reply)))
				}
				fields := j.New("next", frame)
				if effect := objectValue(frame.Get("effect")); effect != nil {
					effects++
					if effects > 1 {
						t.Fatal("Repeated M4 execution", string(j.Encode(reply)))
					}
					switch effect.Get("kind") {
					case "playbook-read":
						if name != "read_playbook_run" {
							t.Fatal(string(j.Encode(effect)))
						}
						if wait, ok := effect.Get("waitSeconds").(float64); !ok || wait < 0 || wait > 300 {
							t.Fatal("Unbounded read request", string(j.Encode(effect)))
						}
					case "playbook-run":
						var original *j.Object
						for _, call := range values(row.Get("calls")) {
							if objectValue(call).Get("method") == "startManualPlaybookRun" {
								original = objectValue(objectValue(call).Get("input"))
							}
						}
						if original == nil || effect.Get("playbookId") != original.Get("playbookId") || !j.DeepEqual(effect.Get("inputs"), objectValue(original.Get("body")).Get("inputs")) || !j.DeepEqual(effect.Get("reasoning_effort"), objectValue(original.Get("body")).Get("reasoning_effort")) || effect.Has("queue") {
							t.Fatalf("Native %s\npredecessor %s", j.Encode(effect), j.Encode(original))
						}
					default:
						t.Fatal("Unexpected physical boundary", string(j.Encode(effect)))
					}
					outcome := j.New("result", j.New("run", row.Get("run"), "output", row.Get("output"), "waitedMs", float64(0)))
					if row.Has("waitedMs") {
						objectValue(outcome.Get("result")).Set("waitedMs", row.Get("waitedMs"))
					}
					if row.Get("readError") == true {
						outcome = j.New("error", "Controlled run source unavailable")
					} else if row.Get("run") == nil {
						outcome = j.New("error", fmt.Sprintf("Playbook run \"%s\" not found", stringValue(effect.Get("runId"))))
					}
					fields.Set("outcome", outcome)
				}
				reply = h.InvokeTool(ctx, "user-1", name, nil, fields)
			}
			if objectValue(reply.Get("next")).Get("completed") == nil {
				t.Fatal("Callback did not finish", string(j.Encode(reply)))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			if !j.DeepEqual(actual, row.Get("expected")) {
				t.Fatalf("Native %s\npredecessor %s", j.Encode(actual), j.Encode(row.Get("expected")))
			}
			// Final formatting and delivery cannot start another M4 run.
			replacement := New(root, app, "user-1", nil)
			defer replacement.Close()
			replayed := replacement.InvokeTool(ctx, "user-1", name, nil, j.New("next", reply.Get("next")))
			if !j.DeepEqual(replayed.Get("result"), reply.Get("result")) || replayed.Get("error") != reply.Get("error") || objectValue(replayed.Get("next")).Get("effect") != nil {
				t.Fatal("Replay changed the accepted result", string(j.Encode(replayed)))
			}
		})
	}
}
