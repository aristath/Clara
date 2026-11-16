package domains

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSelectedAgentToolKeepsConfiguredReasoningAndSelectedDefaultAtModelBoundary(t *testing.T) {
	for _, explicit := range []bool{false, true} {
		t.Run(j.String(explicit), func(t *testing.T) {
			var requests atomic.Int32
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				requests.Add(1)
				want := "quick"
				if explicit {
					want = "deep"
				}
				if input.Get("model") != "queue-model" || input.Get("reasoning_effort") != want {
					t.Error("selected model/reasoning changed", string(j.Encode(input)))
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"}}]}\n\ndata: [DONE]\n\n")
			})
			x, job, _, effect := playbookModelFixture(t, h)
			runtime := objectValue(objectValue(effect.Get("context")).Get("agentRuntime"))
			runtime.Set("reasoningEffort", "quick")
			runtime.Set("reasoningSettings", j.New("reasoningLevels", []any{"quick", "deep"}, "defaultReasoningEffort", "deep"))
			if explicit {
				objectValue(job.Get("args")).Set("reasoning_effort", "deep")
			}
			selected := objectValue(effect.Get("context")).Copy().Merge(j.New("permissionScope", effect.Get("scope"), "workspace", h.root, "agentRunner", true))
			if err := x.registerToolContext(t.Context(), job, selected); err != nil {
				t.Fatal(err)
			}
			value, err := x.invokeTool(t.Context(), job)
			if err != nil || value != "done" || requests.Load() != 1 {
				t.Fatal("selected agent did not use native model boundary once", value, err, requests.Load())
			}
		})
	}
}

func TestSelectedAgentAcceptedSummaryRepairsAfterOwnerLossWithoutAnotherEffect(t *testing.T) {
	h := New(t.TempDir(), editableContextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	fields := j.New("callId", "selected-summary", "agentRunner", true, "playbookId", "summary", "agentRuntime", j.New("model", "selected-model", "mcpHandles", []any{}))
	prepared := h.InvokeTool(t.Context(), "user-1", "spawn_clara_agent", j.New("prompt", "Original selected input"), fields)
	if prepared.Has("error") || objectValue(objectValue(prepared.Get("next")).Get("effect")).Get("kind") != "playbook-agent" {
		t.Fatal(string(j.Encode(prepared)))
	}
	raw := j.New("result", "Accepted selected answer", "toolsSeen", []any{"write_file", "write_file", "read_file"})
	accepted := h.InvokeTool(t.Context(), "user-1", "spawn_clara_agent", nil, j.New("next", prepared.Get("next"), "outcome", j.New("result", raw)))
	frame := objectValue(accepted.Get("next"))
	if frame.Get("stage") != "playbook-agent-result" || !j.DeepEqual(frame.Get("providerResult"), raw) || frame.Get("effect") != nil {
		t.Fatal("selected outcome not retained before presentation", string(j.Encode(accepted)))
	}
	path := filepath.Join(h.appRoot, "data/llm-strings.json")
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	waiting := h.InvokeTool(t.Context(), "user-1", "spawn_clara_agent", nil, j.New("next", frame))
	if waiting.Get("error") == nil || !j.DeepEqual(objectValue(waiting.Get("next")).Get("providerResult"), raw) || objectValue(waiting.Get("next")).Get("effect") != nil {
		t.Fatal("missing strings discarded the answer or restarted inference", string(j.Encode(waiting)))
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", nil)
	t.Cleanup(replacement.Close)
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	finished := invokeUntilCompleted(t, replacement, cancelled, "user-1", "spawn_clara_agent", j.New("prompt", "Must not replace accepted task"), j.New("next", waiting.Get("next")))
	want := "[subagent: 3 tool calls - write_file, read_file]\n\nAccepted selected answer"
	if finished.Has("error") || finished.Get("result") != want || objectValue(finished.Get("next")).Get("effect") != nil {
		t.Fatal("summary repair changed the accepted result", string(j.Encode(finished)))
	}
	replayed := replacement.InvokeTool(t.Context(), "user-1", "spawn_clara_agent", nil, j.New("next", finished.Get("next")))
	if replayed.Has("error") || replayed.Get("result") != want || objectValue(replayed.Get("next")).Get("effect") != nil {
		t.Fatal("replay repeated selected exchange", string(j.Encode(replayed)))
	}
}
