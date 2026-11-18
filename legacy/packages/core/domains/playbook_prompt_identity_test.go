package domains

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Provider IDs are local to one model exchange. Two prompt steps returning the
// same ID must retain their own effects under the original step-prefixed keys.
func TestNativePlaybookPromptToolsKeepTheirStepIdentity(t *testing.T) {
	var path string
	f := nativeScriptFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		prompt, complete := "", false
		for _, value := range values(input.Get("messages")) {
			message := objectValue(value)
			if message.Get("role") == "user" {
				prompt = stringValue(message.Get("content"))
			}
			complete = complete || message.Get("role") == "tool"
		}
		delta := j.New("content", "Done.")
		if !complete {
			delta = j.New("tool_calls", []any{j.New("index", 0, "id", "shared-provider-id", "function", j.New("name", "write_file", "arguments", string(j.Encode(j.New("path", path, "content", prompt, "append", true)))))})
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
	})
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	path = filepath.Join(dir, "accepted.txt")
	for name, text := range map[string]string{"playbook.js": `await prompt("third.md"); await prompt("fourth.md");`, "third.md": "third", "fourth.md": "fourth"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	objectValue(f.request.Get("initialOutputs")).Set("items", "left\nright")
	objectValue(f.request.Get("playbook")).Set("steps", []any{
		j.New("id", "first", "type", "prompt", "config", j.New("prompt", "first")),
		j.New("id", "second", "type", "prompt", "config", j.New("prompt", "second")),
		j.New("id", "each", "type", "loop", "stepId", "items", "parseAs", "lines", "concurrency", 1, "body", []any{j.New("id", "first", "type", "prompt", "config", j.New("prompt", "{{item}}"))}),
		j.New("id", "helpers", "type", "orchestrator", "file", "playbook.js"),
	})
	original := h.effect
	var mu sync.Mutex
	observed := map[string]bool{}
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		frame := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && frame.Get("stage") == "registered" && objectValue(frame.Get("toolInvocation")).Get("name") == "write_file" {
			mu.Lock()
			observed[stringValue(frame.Get("callId"))] = true
			mu.Unlock()
		}
		return original(ctx, action, user, args)
	}
	status, err := f.pump.runNative(t.Context(), f.request)
	data, readErr := os.ReadFile(path)
	mu.Lock()
	defer mu.Unlock()
	want := map[string]bool{"run:/first/shared-provider-id": true, "run:/second/shared-provider-id": true,
		"run:each[0]/first/shared-provider-id": true, "run:each[1]/first/shared-provider-id": true,
		"run:/helpers/call:0/shared-provider-id": true, "run:/helpers/call:1/shared-provider-id": true}
	if err != nil || status != "done" || readErr != nil || string(data) != "firstsecondleftrightthirdfourth" || !reflect.DeepEqual(observed, want) {
		t.Fatal("prompt-local provider IDs collided or lost their predecessor prefix", err, status, readErr, string(data), observed, want, objectValue(f.call("getPlaybookRun", "run")).Get("error"))
	}
}
