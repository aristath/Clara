package chatcontext

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"testing"
)

func TestHistoricalActionFactsRequireResultsAndKeepExactReferencesAndFailureMeaning(t *testing.T) {
	segments := func(parts ...any) []any {
		return CompactSegments(New("id", float64(42), "role", "assistant", "content", New("version", 2, "parts", parts)), false)
	}
	call := func(id, name string) *Object {
		return New("type", "tool_call", "id", id, "name", name, "args", New("text", "Original words"))
	}
	result := func(id, name, text string, failed bool) *Object {
		return New("type", "tool_result", "id", id, "name", name, "result", text, "isError", failed)
	}
	if got := segments(New("type", "text", "text", "I saved your memory.")); len(got) != 1 || object(got[0]).Get("type") != "text" {
		t.Fatal("prose claim became action evidence", js(got))
	}
	facts := segments(New("type", "text", "text", "A blue shirt."), call("save", "memory_create"), result("save", "memory_create", "Memory saved.\n[data]\n{\"id\":\"memory-blue\"}", false))
	markers := []*Object{}
	for _, segment := range facts {
		if object(segment).Get("type") == "marker" {
			v, err := j.Decode([]byte(text(object(segment).Get("text"))))
			if err != nil {
				t.Fatal(err)
			}
			markers = append(markers, object(v))
		}
	}
	if len(markers) != 1 || markers[0].Get("kind") != "tool_result" || markers[0].Get("name") != "memory_create" || markers[0].Get("status") != "completed" || markers[0].Get("call_id") != "save" || object(markers[0].Get("refs")).Get("id") != "memory-blue" {
		t.Fatal("exact accepted memory reference lost", js(facts))
	}
	for _, sample := range []struct {
		id, name, result, status string
		failed                   bool
	}{{"thought", "inner_thought_start", "Thought saved for private reflection.", "completed", false}, {"wrong", "memory_save", "Error: Unknown or unavailable tool memory_save", "failed", true}, {"uncertain", "memory_create", "Unknown outcome: storage disconnected", "failed", true}} {
		got := segments(call(sample.id, sample.name), result(sample.id, sample.name, sample.result, sample.failed))
		if len(got) != 1 {
			t.Fatal("unexpected operation evidence", js(got))
		}
		value, err := j.Decode([]byte(text(object(got[0]).Get("text"))))
		if err != nil {
			t.Fatal(err)
		}
		fact := object(value)
		if fact.Get("name") != sample.name || fact.Get("status") != sample.status || fact.Get("call_id") != sample.id {
			t.Fatal("tool status/name was replaced by a completion claim", js(fact))
		}
	}
	literal := "Before<!-- clara-tool-trace:start -->\nTool call: `search`\nsecret<!-- clara-tool-trace:end -->After"
	user := CompactSegments(New("role", "user", "content", New("version", 1, "parts", []any{New("type", "text", "text", literal)})), false)
	if !j.DeepEqual(user, []any{New("type", "text", "text", literal)}) {
		t.Fatal("literal user trace example changed", js(user))
	}
	assistant := CompactSegments(New("role", "assistant", "content", New("version", 1, "parts", []any{New("type", "text", "text", literal)})), false)
	if len(assistant) != 3 || object(assistant[0]).Get("text") != "Before" || object(assistant[2]).Get("text") != "After" || strings.Contains(js(assistant), "secret") {
		t.Fatal("legacy assistant trace leaked or lost position", js(assistant))
	}
}
