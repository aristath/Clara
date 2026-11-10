package playbooks

import (
	"math"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestStorePaginationKeepsOriginalTypeScriptLimitsAndCursors(t *testing.T) {
	for _, row := range []struct {
		limit        any
		runs, events int
	}{{float64(1e20), 2, 3}, {math.MaxFloat64, 2, 3}, {"Infinity", 2, 3}, {"NaN", 0, 0}, {"-Infinity", 1, 1}} {
		f := testFiles(t, t.TempDir())
		if len(array(mustCall(t, f, "listPlaybookRuns", row.limit))) != 0 {
			t.Fatal("empty history was not empty")
		}
		for _, id := range []string{"one", "two"} {
			mustCall(t, f, "createPlaybookRun", j.New("id", id, "playbookId", "test", "mode", "manual", "runAsUserId", "user-1"), float64(1))
		}
		for _, at := range []float64{1, 2, 3} {
			mustCall(t, f, "appendPlaybookRunEvent", "one", "note", j.New("at", at), nil, at)
		}
		if len(array(mustCall(t, f, "listPlaybookRuns", row.limit))) != row.runs || len(array(mustCall(t, f, "listPlaybookRunEvents", "one", row.limit))) != row.events || len(array(mustCall(t, f, "listPlaybookRunEvents", "one", row.limit, float64(1)))) != min(row.events, 2) {
			t.Fatal("predecessor pagination limit changed", row.limit)
		}
		if object(mustCall(t, f, "getPlaybookRun", "two")).Get("id") != "two" {
			t.Fatal("pagination changed canonical history")
		}
	}
	f := fixture(t)
	for _, at := range []float64{30, 10, 20} {
		mustCall(t, f, "appendPlaybookRunEvent", "one", "note", j.New("at", at), nil, at)
	}
	for _, row := range []struct {
		after any
		ids   []any
	}{
		{nil, []any{2, 3, 1}}, {"Infinity", []any{}}, {"NaN", []any{}}, {"-Infinity", []any{2, 3, 1}},
		{float64(2), []any{3, 1}}, {float64(1), []any{}}, {float64(1.5), []any{2, 3}}, {float64(999), []any{}}, {float64(0), []any{2, 3, 1}},
	} {
		for _, limit := range []int{20, 1} {
			ids := []any{}
			for _, value := range array(mustCall(t, f, "listPlaybookRunEvents", "one", float64(limit), row.after)) {
				ids = append(ids, object(value).Get("id"))
			}
			if string(j.Encode(ids)) != string(j.Encode(row.ids[:min(len(row.ids), limit)])) {
				t.Fatal("predecessor event cursor changed", row.after, j.Encode(ids))
			}
		}
	}
}

// The old adapter normalized explicitly cleared optional fields to null and
// omitted other undefined fields. Check that canonical patches keep that meaning.
func TestStorePartialPatchesPreserveOriginalMetadataAndArtifacts(t *testing.T) {
	f := fixture(t)
	mustCall(t, f, "updatePlaybookRun", "one", j.New("title", "saved title", "reasoningEffort", "high", "error", "retained", "currentStepId", "save", "outputArtifacts", []any{j.New("id", "artifact")}), float64(2))
	unchanged := object(mustCall(t, f, "updatePlaybookRun", "one", j.New(), float64(3)))
	if unchanged.Get("title") != "saved title" || unchanged.Get("reasoningEffort") != "high" {
		t.Fatal("omitted fields were cleared")
	}
	run := object(mustCall(t, f, "updatePlaybookRun", "one", j.New("title", nil, "reasoningEffort", nil), float64(4)))
	if run.Get("title") != nil || run.Get("reasoningEffort") != nil || run.Get("error") != "retained" || run.Get("currentStepId") != "save" || !j.DeepEqual(run.Get("outputArtifacts"), []any{j.New("id", "artifact")}) {
		t.Fatal("partial run patch lost retained state", j.Encode(run))
	}
	base := j.New("runId", "one", "stepId", "save", "stepType", "tool")
	mustCall(t, f, "upsertPlaybookRunStep", base.Copy().Merge(j.New("timeoutSeconds", 30, "requiresLlm", true, "waitedForIdle", true, "idempotencyKey", "key", "error", "error", "startedAt", 1, "completedAt", 2, "inputArtifacts", []any{1}, "outputArtifacts", []any{2}, "retryCount", 3, "resumePolicy", "non_resumable")), float64(5))
	step := object(mustCall(t, f, "upsertPlaybookRunStep", base, float64(6)))
	if step.Get("timeoutSeconds") != float64(30) || step.Get("requiresLlm") != true || step.Get("error") != "error" {
		t.Fatal("omitted step metadata was lost", j.Encode(step))
	}
	step = object(mustCall(t, f, "upsertPlaybookRunStep", base.Copy().Merge(j.New("timeoutSeconds", nil, "requiresLlm", nil, "waitedForIdle", nil, "idempotencyKey", nil, "error", nil, "startedAt", nil, "completedAt", nil)), float64(7)))
	for _, field := range []string{"timeoutSeconds", "idempotencyKey", "error", "startedAt", "completedAt"} {
		if step.Get(field) != nil {
			t.Fatal("explicit clear was lost", field, j.Encode(step))
		}
	}
	if step.Get("requiresLlm") != false || step.Get("waitedForIdle") != false || string(j.Encode(step.Get("inputArtifacts"))) != "[1]" || string(j.Encode(step.Get("outputArtifacts"))) != "[2]" || string(j.Encode(step.Get("retryCount"))) != "3" || step.Get("resumePolicy") != "non_resumable" {
		t.Fatal("partial step patch lost retained state", j.Encode(step))
	}
}
