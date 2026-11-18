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

func TestNativePlaybookModelPreservesReasoningAndContextBoundaries(t *testing.T) {
	for _, playbook := range []bool{false, true} {
		for _, effort := range []string{"low", "medium", "xhigh", "custom-effort", ""} {
			t.Run(fmt.Sprintf("playbook=%v/effort=%s", playbook, effort), func(t *testing.T) {
				var seen atomic.Pointer[j.Object]
				h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
					seen.Store(objectValue(j.Clone(input)))
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Done.\"}}]}\n\ndata: [DONE]\n\n")
				})
				x, job, frame, effect := playbookModelFixture(t, h)
				// Use the shipped context template, rather than fixture prose which
				// cannot establish conditional working-directory guidance.
				if err := os.Remove(filepath.Join(h.root, "CONTEXT.md")); err != nil {
					t.Fatal(err)
				}
				effect.Del("reasoningEffort")
				if effort != "" {
					effect.Set("reasoningEffort", effort)
				}
				if !playbook {
					objectValue(effect.Get("context")).Del("playbookId")
				}
				reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "model-context-parity")
				request := seen.Load()
				if err != nil || reply.Get("failure") != nil || objectValue(reply.Get("value")).Get("result") != "Done." || request == nil {
					t.Fatal("native context model failed", err, j.Encode(reply))
				}
				if effort == "" && request.Has("reasoning_effort") || effort != "" && request.Get("reasoning_effort") != effort {
					t.Fatal("reasoning effort changed", effort, j.Encode(request))
				}
				system := stringValue(objectValue(values(request.Get("messages"))[0]).Get("content"))
				if strings.Contains(system, "Today's date and time is") || strings.Contains(system, "Run mode:") || strings.Contains(system, "Playbook_CWD()") != playbook {
					t.Fatal("context gained a clock/mode or lost its playbook boundary", system)
				}
				if playbook && (!strings.Contains(system, "PLAYBOOK_CWD") || !strings.Contains(system, "/selected/playbook-cwd")) {
					t.Fatal("playbook guidance lost the selected work directory", system)
				}
				if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}
