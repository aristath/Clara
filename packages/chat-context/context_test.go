package chatcontext

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"strings"
	"testing"
)

func TestContextSelectionKeepsOriginalIdentityReferencesAndEquivalentBoundaries(t *testing.T) {
	user := New("role", "user", "content", "Current")
	messages := []any{user, New("role", "assistant", "content", strings.Repeat("word ", 1000)), New("role", "assistant", "name", "changed", "content", "Old injected data"), user}
	before := js(messages)
	selected, err := Rolling(messages, New("tokenLimit", 500, "identities", []any{float64(7), nil, nil, float64(7)}, "recollectionIndices", []any{float64(2)}))
	if err != nil || js(selected.Get("indices")) != "[0,3]" || js(messages) != before {
		t.Fatal("latest shared source identity or old recollection eviction changed", js(selected), err)
	}
	reference := New("sessionId", "chat", "messageId", float64(1))
	if ProjectReference(New("role", "assistant"), reference).Get("drop") == true || ProjectReference(New("role", "assistant", "content", nil), reference).Get("drop") != true {
		t.Fatal("absent content conflated with explicit empty assistant row")
	}
	literal := " \n<think>private</think>Alpha<think>private</think> \n"
	for _, role := range []string{"assistant", "user"} {
		message := New("role", role, "content", New("parts", []any{New("type", "text", "text", literal)}))
		want := literal
		if role == "assistant" {
			want = "Alpha"
		}
		if segments := CompactSegments(message, false); !j.DeepEqual(segments, []any{New("type", "text", "text", want)}) {
			t.Fatal("assistant whitespace/user literal projection changed", role, js(segments))
		}
	}
	if Window(10, .5) != float64(10) || Window(.5, 10) != float64(0) || Window("8192", 16384) != float64(8192) || CleanCompactOutput("Here is a shorter version\u00a0:\ufeff“Gist.”") != "Gist." {
		t.Fatal("equivalent fractional capacity or Unicode wrapper cleanup changed")
	}
	assistant := New("role", "assistant", "content", nil, "tool_calls", []any{New("id", "c", "type", "function", "function", New("name", "read", "arguments", "{}"))})
	before = js(assistant)
	bounded := BoundTools([]any{assistant}, nil, math.NaN())
	call := object(array(object(array(bounded.Get("messages"))[0]).Get("tool_calls"))[0])
	if object(call.Get("function")).Get("arguments") != `{"arguments_omitted":true,"history":"read_chat_messages"}` || js(assistant) != before {
		t.Fatal("unavailable budget lost retrievable argument reference or changed source", js(bounded))
	}
}

func TestNativeActionSummary(t *testing.T) {
	result := New("type", "tool_result", "id", "c", "name", "presence_write", "result", "Presence saved.")
	value, err := j.Decode([]byte(ActionSummary(result, float64(1), false)))
	if err != nil {
		t.Fatal(err)
	}
	facts := object(value)
	if facts.Get("kind") != "tool_result" || facts.Get("name") != "presence_write" || facts.Get("call_id") != "c" || facts.Get("status") != "completed" {
		t.Fatalf("lost native action result: %s", js(facts))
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
func TestRollingEvictsReturnedReflectionWithItsSourceInsteadOfPinningIt(t *testing.T) {
	ref := New("sessionId", "chat", "messageId", float64(1))
	messages := []any{New("role", "system", "content", "Instructions"), New("role", "assistant", "content", "Previous"), New("role", "system", "name", "clara_inner_reflection", "content", strings.Repeat("Old reflection ", 200)), New("role", "user", "content", "Current user turn")}
	before := js(messages)
	selected, err := Rolling(messages, New("tokenLimit", 200, "references", []any{nil, ref, ref, New("sessionId", "chat", "messageId", float64(2))}))
	if err != nil || js(selected.Get("indices")) != "[0,3]" || js(messages) != before {
		t.Fatal("Returned reflection escaped source budget or changed inputs", js(selected), err)
	}
}
