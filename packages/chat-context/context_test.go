package chatcontext

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestNestedReceiptOriginsAndDamagedCycles(t *testing.T) {
	call := New("type", "tool_call", "id", "c", "name", "run_playbook", "shortcode", New("name", "image", "revision", "r", "raw", "<image>Garden</image>", "notes", []any{}))
	first := New("type", "tool_result", "id", "c", "name", "run_playbook", "result", `Tool job accepted. {"job_id":"j1"}`)
	second := New("type", "tool_result", "id", "job-result:j1", "name", "run_playbook", "result", `Tool job accepted. {"job_id":"j2"}`)
	terminal := New("type", "tool_result", "id", "job-result:j2", "name", "run_playbook", "result", "Ready.")
	value, err := j.Decode([]byte(ActionSummary(terminal, []any{call, first, second, terminal}, float64(1), false)))
	if err != nil {
		t.Fatal(err)
	}
	facts := object(value)
	if facts.Get("kind") != "inline_action_result" || facts.Get("name") != "image" || facts.Get("call_id") != "c" || facts.Get("job_id") != "j2" {
		t.Fatalf("lost origin: %s", js(facts))
	}
	cycle := New("type", "tool_result", "id", "job-result:cycle", "name", "run_playbook", "result", `Tool job accepted. {"job_id":"cycle"}`)
	if origin := shortcodeOrigin(cycle, []any{cycle}); origin != nil {
		t.Fatal("cycle invented an action origin")
	}
}
func TestCompactionCalculationDoesNotMutateItsPreparedSnapshot(t *testing.T) {
	message := New("id", 1, "role", "user", "content", New("version", 1, "parts", []any{New("type", "text", "text", "A long description that can be shortened to a gist.")}))
	prepared := CompactSegments(message, false)
	before := js(prepared)
	settings := New("model", "configured", "prompt", "Summarize.")
	outcomes := []any{New("output", "Gist.", "finish_reason", "stop")}
	first := FinishCompaction(message, settings, 100, outcomes, prepared)
	second := FinishCompaction(message, settings, 100, outcomes, prepared)
	if before != js(prepared) || !j.DeepEqual(first, second) {
		t.Fatal("retry changed the prepared snapshot or result")
	}
}
func TestUnicodeContinuationRetainsRepairAssociations(t *testing.T) {
	message := func(id, result string, query any, failed bool) *Object {
		return New("role", "assistant", "content", New("version", 2, "parts", []any{New("type", "tool_call", "id", id, "name", "memory_search", "args", New("query", query)), New("type", "tool_result", "id", id, "name", "memory_search", "result", result, "isError", failed)}))
	}
	failed := message("bad", "Error: Unknown or unavailable tool memory_search", New("text", "blue"), true)
	continuing := New("role", "user", "content", New("version", 1, "parts", []any{New("type", "text", "text", "yes,\u00a0continue!")}))
	fixed := message("good", "Found.", New("text", "blue"), false)
	if !ResolvedFailures([]any{failed, continuing, fixed})["bad"] {
		t.Fatal("Unicode whitespace broke the continuation association")
	}
}
