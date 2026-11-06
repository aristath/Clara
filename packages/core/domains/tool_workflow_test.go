package domains

import (
	"context"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeWorkflowToolsRetainThePreparedRequestAndAcceptedOutcome(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, name := range []string{"foreach", "repeat", "consult_magi", "spawn_clara_agent"} {
		t.Run(name, func(t *testing.T) {
			h := New(t.TempDir(), app, "user-1", nil)
			t.Cleanup(h.Close)
			args := j.New("prompt", "Original prompt", "reasoning_effort", "medium")
			if name == "repeat" {
				args = j.New("count", "2", "body", j.New("prompt", "Original {{index}}"))
			}
			if name == "foreach" {
				args = j.New("items", []any{float64(1), float64(2)}, "concurrency", "2", "body", j.New("prompt", "Original {{item}}"))
			}
			fields := j.New("callId", name+"-original", "agentRunner", true, "parentJobId", "parent-job", "parentIteration", float64(3), "profile", "chat", "reasoningLevels", []any{"low", "medium", "high"})
			initial := h.InvokeTool(context.Background(), "user-1", name, args, fields)
			next := objectValue(initial.Get("next"))
			effect := objectValue(next.Get("effect"))
			if initial.Get("error") != nil || effect.Get("kind") != "workflow" || effect.Get("name") != name {
				t.Fatal(string(j.Encode(initial)))
			}
			runtime := objectValue(effect.Get("context"))
			if runtime.Get("parentJobId") != "parent-job" || runtime.Get("parentIteration") != float64(3) {
				t.Fatal("Lost native parent identity", string(j.Encode(effect)))
			}
			if name == "repeat" && objectValue(effect.Get("args")).Get("count") != float64(2) {
				t.Fatal("Registry normalization was skipped", string(j.Encode(effect)))
			}
			if name == "foreach" && objectValue(effect.Get("args")).Get("concurrency") != float64(2) {
				t.Fatal("Registry normalization was skipped", string(j.Encode(effect)))
			}
			accepted := j.New("ok", true, "text", "Accepted original workflow", "data", j.New("job_id", "original-job"))
			done := h.InvokeTool(context.Background(), "user-1", name, j.New("prompt", "Must not run"), j.New("next", next, "outcome", j.New("result", accepted)))
			if !j.DeepEqual(done.Get("result"), accepted) || objectValue(done.Get("next")).Get("completed") == nil {
				t.Fatal(string(j.Encode(done)))
			}
			replay := h.InvokeTool(context.Background(), "user-1", name, j.New(), j.New("next", done.Get("next")))
			if !j.DeepEqual(replay.Get("result"), accepted) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("Accepted workflow was requested twice", string(j.Encode(replay)))
			}
		})
	}
}

func TestNativeContextualAgentRemainsUnavailableWithoutItsRunner(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	reply := h.InvokeTool(context.Background(), "user-1", "spawn_clara_agent", j.New("prompt", float64(42)), j.New("callId", "no-runner"))
	result := objectValue(reply.Get("result"))
	if reply.Get("error") != nil || result.Get("ok") != false || objectValue(reply.Get("next")).Get("effect") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	text, err := h.llmString("tool_results.contextual.agent_unavailable", nil)
	if err != nil || result.Get("text") != text {
		t.Fatal(string(j.Encode(reply)), err)
	}
}
