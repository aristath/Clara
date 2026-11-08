package domains

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookPromptKeepsTheRetryMarkerBeforeRecoveredOutput(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		w.Header().Set("Content-Type", "text/event-stream")
		content := "Recovered."
		if requests.Add(1) == 1 {
			content = strings.Repeat("abc", 30)
		}
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("content", content))})))
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	frame.Del("toolInvocation")
	frame.Set("domain", "playbook-action")
	frame.Set("user", "user-1")
	effect.Set("useTools", false)
	effect.Set("stepId", "step")
	chunks := []string{}
	reply, err := x.nativePlaybookPrompt(t.Context(), job, frame, effect, "retry-prompt", func(event *j.Object) error {
		if event.Get("type") != "node:token" || event.Get("id") != "step" {
			t.Error("prompt stream identity changed", string(j.Encode(event)))
		}
		chunks = append(chunks, stringValue(event.Get("text")))
		return nil
	})
	result, failure := providerOutcome(reply)
	if err != nil || failure != nil || requests.Load() != 2 || objectValue(result).Get("result") != "Recovered." {
		t.Fatal("loop retry lost its accepted result or repeated inference", err, failure, requests.Load(), string(j.Encode(reply)))
	}
	found := false
	for index, text := range chunks {
		if text == "\n[loop detected; retrying response]\n" {
			found = true
			if index+1 >= len(chunks) || chunks[index+1] != "Recovered." {
				t.Fatal("retry marker no longer precedes recovered output", chunks)
			}
		}
	}
	if !found {
		t.Fatal("prompt retry marker was lost", chunks)
	}
}

func TestNativePlaybookPromptKeepsOrderedJavaScriptContextAndAcceptedOutput(t *testing.T) {
	var requests atomic.Int32
	f := nativeScriptFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		requests.Add(1)
		found := false
		for _, value := range values(input.Get("messages")) {
			message := objectValue(value)
			if message.Get("role") == "user" {
				found = true
				if message.Get("content") != `α🐶 {"rows":[0,false,null]} , "2026-11-02T10:00:00.000Z" {{unresolved}}` {
					t.Error("ordered context substitutions changed", message.Get("content"))
				}
			}
		}
		if !found {
			t.Error("prompt user context was lost")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"}}]}\n\ndata: [DONE]\n\n")
	})
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	for name, source := range map[string]string{
		"playbook.js": `await prompt("PROMPT.md",{useTools:false,context:{name:"{{later}}",later:"α🐶",data:{rows:[0,false,null]},absent:undefined,date:new Date("2026-11-02T10:00Z")}});`,
		"PROMPT.md":   "{{name}} {{data}} {{absent}} {{date}} {{unresolved}}",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		status, err := f.pump.runNative(t.Context(), f.request)
		if err != nil || status != "done" || requests.Load() != 1 || f.call("getPlaybookStepOutput", "run", "script") != "done" {
			t.Fatal("accepted prompt output changed or inference repeated", status, err, requests.Load())
		}
	}
}
