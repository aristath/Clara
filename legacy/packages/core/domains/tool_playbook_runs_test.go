package domains

import (
	"context"
	"os"

	"path/filepath"
	"strings"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookToolsKeepConfiguredListingsNamedInputsAndNestedAdmissionBoundary(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, id := range []string{"rate-security", "draft-note"} {
		dir := filepath.Join(h.root, "playbooks", id)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		name := "Rate Security"
		if id == "draft-note" {
			name = "Draft Note"
		}
		if err := os.WriteFile(filepath.Join(dir, "playbook.json"), j.Encode(j.New("name", name, "enabled", id != "draft-note", "schedule", nil, "runAs", "caller")), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte("await finish({ok:true,text:'Rated'});"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, args := range []*j.Object{j.New(), j.New("enabled_only", true)} {
		reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "list_playbooks", args, j.New("callId", uuid()))
		text := stringValue(objectValue(reply.Get("result")).Get("text"))
		if reply.Has("error") || !strings.Contains(text, "rate-security") || !strings.Contains(text, "draft-note") || strings.Contains(text, "disabled") {
			t.Fatal("legacy enabled metadata changed listing", string(j.Encode(reply)))
		}
	}
	inputs := j.New("symbol", "EXAMPLE.US", "refresh", true, "limit", 3, "entities", []any{"Mary", "Τζον"})
	reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "run_playbook", j.New("playbook_id", "Rate Security", "inputs", inputs, "reasoning_effort", "xhigh"), j.New("callId", "named-run"))
	effect := objectValue(objectValue(reply.Get("next")).Get("effect"))
	if reply.Has("error") || effect.Get("kind") != "playbook-run" || effect.Get("playbookId") != "rate-security" || effect.Get("reasoning_effort") != "xhigh" || !j.DeepEqual(effect.Get("inputs"), inputs) {
		t.Fatal("named manual admission changed inputs/reasoning", string(j.Encode(reply)))
	}
	denied := h.InvokeTool(t.Context(), "user-1", "run_playbook", j.New("playbook_id", "rate-security"), j.New("callId", "nested", "playbookId", "parent"))
	if !strings.Contains(stringValue(denied.Get("error")), "runPlaybook() helper") || objectValue(denied.Get("next")).Get("effect") != nil {
		t.Fatal("nested tool admitted a waiting queue child", string(j.Encode(denied)))
	}
}

func TestPlaybookReadToolKeepsPendingAndTerminalResultMeaning(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, status := range []string{"queued", "running", "waiting", "failed", "cancelled", "interrupted", "succeeded"} {
		first := h.InvokeTool(t.Context(), "user-1", "read_playbook_run", j.New("run_id", "existing-"+status), j.New("callId", status))
		raw := j.New("run", j.New("id", "existing-"+status, "playbookId", "rating", "status", status, "error", "Controlled failure"), "output", j.New("stepId", "rating", "output", `{"rating":0.72}`))
		accepted := h.InvokeTool(t.Context(), "user-1", "read_playbook_run", nil, j.New("next", first.Get("next"), "outcome", j.New("result", raw)))
		finished := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_playbook_run", nil, j.New("next", accepted.Get("next")))
		result := objectValue(finished.Get("result"))
		data := objectValue(result.Get("data"))
		pending := status == "queued" || status == "running" || status == "waiting"
		text := stringValue(result.Get("text"))
		if first.Has("error") || accepted.Has("error") || finished.Has("error") || result.Get("ok") != (pending || status == "succeeded") || data.Get("status") != status || data.Get("final") != !pending || data.Get("outputStepId") != "rating" || !strings.Contains(text, status) || status == "succeeded" && !strings.Contains(text, `"rating":0.72`) {
			t.Fatal("pending observation/terminal failure meaning changed", status, string(j.Encode(finished)))
		}
	}
}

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
