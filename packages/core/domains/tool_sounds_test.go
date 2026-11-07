package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSoundToolsMatchActualTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/sounds-application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			h := New(t.TempDir(), app, "user-1", nil)
			defer h.Close()
			name := stringValue(row.Get("name"))
			request := objectValue(row.Get("context")).Copy().Merge(j.New("callId", row.Get("label")))
			var reply *j.Object
			if row.Get("mode") == "callback" {
				reply = h.beginSoundTool(context.Background(), j.New("domain", "tool", "op", name, "args", row.Get("args"), "context", row.Get("context"), "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", name)))
			} else {
				reply = h.InvokeTool(context.Background(), "user-1", name, objectValue(row.Get("args")), request)
			}
			expected := objectValue(row.Get("expected"))
			if effect := objectValue(objectValue(reply.Get("next")).Get("effect")); effect != nil {
				calls := values(row.Get("calls"))
				if len(calls) == 0 || effect.Get("kind") != "sound" {
					t.Fatalf("Unexpected effect %s", j.Encode(reply))
				}
				last := objectValue(calls[len(calls)-1])
				if len(calls) > 1 || last.Get("method") == "wait" {
					if effect.Get("method") != "play" || effect.Get("messageId") != objectValue(calls[0]).Get("messageId") {
						t.Fatal("Playback lost its response-loop wait", string(j.Encode(reply)))
					}
				}
				if last.Get("method") != "wait" && effect.Get("method") != last.Get("method") {
					t.Fatalf("Effect %s; original %s", j.Encode(effect), j.Encode(calls))
				}
				if last.Get("method") == "play" {
					options := objectValue(last.Get("options"))
					if effect.Get("sequence") != last.Get("sequence") || effect.Get("duration") != options.Get("duration") || effect.Get("messageId") != options.Get("messageId") {
						t.Fatalf("Effect %s; original %s", j.Encode(effect), j.Encode(calls))
					}
				}
				outcome := j.New("result", row.Get("raw"))
				if expected.Get("error") != nil {
					outcome = j.New("error", expected.Get("error"))
				}
				cancelled, cancel := context.WithCancel(context.Background())
				cancel()
				reply = h.InvokeTool(cancelled, "user-1", name, nil, request.Copy().Merge(j.New("next", reply.Get("next"), "outcome", outcome)))
			}
			if reply.Get("error") != expected.Get("error") || !j.DeepEqual(reply.Get("result"), expected.Get("result")) {
				t.Fatalf("Got %s; predecessor %s", j.Encode(reply), j.Encode(expected))
			}
			frame := objectValue(reply.Get("next"))
			if frame.Get("completed") == nil {
				t.Fatal("Sound outcome was not retained", string(j.Encode(reply)))
			}
			replacement := New(h.root, app, "user-1", nil)
			defer replacement.Close()
			replay := replacement.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", frame))
			if replay.Get("error") != reply.Get("error") || !j.DeepEqual(replay.Get("result"), reply.Get("result")) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("Replacement changed the accepted playback outcome", string(j.Encode(replay)))
			}
		})
	}
}
