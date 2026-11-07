package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestIdentityReferenceToolMatchesActualTypeScript(t *testing.T) {
	bytes, err := os.ReadFile("testdata/identity-refs-tool-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			h := New(root, app, "user-1", nil)
			defer h.Close()
			if saved := h.setting("user-1", "save-device", objectValue(row.Get("settings"))); saved.Get("error") != nil {
				t.Fatal(string(j.Encode(saved)))
			}
			name := "select_identity_references"
			var reply *j.Object
			if row.Get("mode") == "callback" {
				reply = h.beginSubconsciousTool(context.Background(), j.New("op", name, "args", row.Get("args"), "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", name)))
			} else {
				reply = h.InvokeTool(context.Background(), "user-1", name, objectValue(row.Get("args")), j.New("callId", row.Get("label")))
			}
			calls := []any{}
			if effect := objectValue(objectValue(reply.Get("next")).Get("effect")); effect != nil {
				if effect.Get("kind") != "subconscious-completion" {
					t.Fatal(string(j.Encode(reply)))
				}
				calls = append(calls, effect.Without("kind"))
				outcome := j.New("result", j.New("completion", row.Get("raw"), "elapsed_ms", float64(25.5)))
				if failure := objectValue(row.Get("error")); failure != nil {
					outcome = failure.Without("message").Merge(j.New("error", failure.Get("message")))
				}
				cancelled, cancel := context.WithCancel(context.Background())
				cancel()
				reply = h.InvokeTool(cancelled, "user-1", name, nil, j.New("next", reply.Get("next"), "outcome", outcome))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			if !j.DeepEqual(actual, row.Get("expected")) {
				t.Fatalf("Got %s; predecessor %s", j.Encode(actual), j.Encode(row.Get("expected")))
			}
			if !j.DeepEqual(calls, row.Get("calls")) {
				t.Fatalf("Requests got %s; predecessor %s", j.Encode(calls), j.Encode(row.Get("calls")))
			}
			frame := objectValue(reply.Get("next"))
			if frame.Get("completed") == nil {
				t.Fatal("Outcome was not retained", string(j.Encode(reply)))
			}
			replacement := New(root, app, "user-1", nil)
			defer replacement.Close()
			replay := replacement.InvokeTool(context.Background(), "user-1", name, j.New("prompt", "Different input"), j.New("next", frame))
			if !j.DeepEqual(replay.Get("result"), reply.Get("result")) || replay.Get("error") != reply.Get("error") || objectValue(replay.Get("next")).Has("effect") {
				t.Fatal("Replay changed the outcome or repeated inference", string(j.Encode(replay)))
			}
		})
	}
}
