package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestLightingToolsMatchActualTypeScriptCallbacksAndPhysicalRequests(t *testing.T) {
	data, err := os.ReadFile("testdata/lighting-application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range values(decoded) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			h := New(t.TempDir(), app, "user-1", nil)
			t.Cleanup(h.Close)
			name := stringValue(row.Get("name"))
			request := j.New("callId", "lighting-predecessor")
			var reply *j.Object
			if row.Get("mode") == "callback" {
				input := j.New("domain", "tool", "op", name, "user", "user-1", "args", row.Get("args"), "callId", "lighting-predecessor", "toolInvocation", j.New("user", "user-1", "name", name))
				reply = h.beginLightingTool(context.Background(), input)
			} else {
				reply = h.InvokeTool(context.Background(), "user-1", name, objectValue(row.Get("args")), request)
			}
			calls := []any{}
			if effect := objectValue(objectValue(reply.Get("next")).Get("effect")); effect != nil {
				if effect.Get("kind") != "lighting" {
					t.Fatal(string(j.Encode(reply)))
				}
				method := stringValue(effect.Get("method"))
				args := append([]any{}, values(effect.Get("args"))...)
				if method == "control" || method == "set" || method == "save" || method == "playNamed" {
					args = append(args, nil)
				}
				calls = append(calls, j.New("method", method, "args", args))
				outcome := j.New()
				if row.Has("value") {
					outcome.Set("result", row.Get("value"))
				}
				acceptedContext, cancelAccepted := context.WithCancel(context.Background())
				cancelAccepted()
				reply = h.InvokeTool(acceptedContext, "user-1", name, nil, request.Copy().Merge(j.New("next", reply.Get("next"), "outcome", outcome)))
				// The common receipt retains the shaped outcome before canonical
				// settlement. Owner replacement and cancellation cannot repeat it.
				next := objectValue(reply.Get("next"))
				if next.Get("completed") == nil {
					t.Fatal(string(j.Encode(reply)))
				}
				fresh := New(h.root, app, "user-1", nil)
				t.Cleanup(fresh.Close)
				cancelled, cancel := context.WithCancel(context.Background())
				cancel()
				reply = fresh.InvokeTool(cancelled, "user-1", name, nil, j.New("next", next))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			if !j.DeepEqual(actual, row.Get("expected")) {
				t.Fatalf("got %s\nwant %s", j.Encode(actual), j.Encode(row.Get("expected")))
			}
			if !j.DeepEqual(calls, row.Get("calls")) {
				t.Fatalf("physical calls %s\nwant %s", j.Encode(calls), j.Encode(row.Get("calls")))
			}
			if objectValue(reply.Get("next")).Get("completed") == nil {
				t.Fatal("Outcome was not retained")
			}
		})
	}
}
