package chatcontext

import (
	"errors"
	"strings"
	"testing"
)

func TestCountedSelectionTrustsTokenizerInsteadOfSchemaHeuristics(t *testing.T) {
	tools := []any{New("type", "function", "function", New("name", "large", "description", strings.Repeat("opaque", 10000)))}
	calls := 0
	selected, err := RollingCounted([]any{New("role", "system", "content", "system"), New("role", "user", "content", "current")}, New("tools", tools, "tokenLimit", 100), func(messages, got []any) (float64, error) {
		calls++
		if len(messages) != 2 || len(got) != 1 {
			t.Fatal("incomplete prompt sent to tokenizer")
		}
		return 42, nil
	})
	if err != nil || selected.Get("inputTokens") != float64(42) || selected.Has("safetyTokens") || calls != 1 {
		t.Fatal(selected, err, calls)
	}
}

func TestCountedSelectionEvictsWholeGroupsAndKeepsCurrentRequest(t *testing.T) {
	messages := []any{New("role", "system", "content", "system"), New("role", "assistant", "content", nil, "tool_calls", []any{New("id", "call", "type", "function", "function", New("name", "read", "arguments", "{}"))}), New("role", "tool", "tool_call_id", "call", "content", "old result"), New("role", "user", "content", "current")}
	selected, err := RollingCounted(messages, New("tokenLimit", 40), func(messages, tools []any) (float64, error) { return float64(len(messages) * 10), nil })
	if err != nil {
		t.Fatal(err)
	}
	indices := array(selected.Get("sourceIndices"))
	if len(indices) != 2 || number(indices[0]) != 0 || number(indices[1]) != 3 || number(selected.Get("omittedMessages")) != 2 {
		t.Fatal(js(selected))
	}
}

func TestCountedSelectionOmitsMemoriesByMeasuredCompletePrompt(t *testing.T) {
	messages := []any{New("role", "system", "content", "system"), New("role", "user", "content", "current")}
	options := New("tokenLimit", 35, "references", []any{nil, New("messageId", float64(1))}, "recollections", []any{[]any{float64(1), []any{New("id", "a", "content", "first"), New("id", "b", "content", "second")}}})
	selected, err := RollingCounted(messages, options, func(messages, tools []any) (float64, error) { return float64(len(messages) * 10), nil })
	if err != nil || len(array(selected.Get("recollectionReferences"))) != 3 || len(array(selected.Get("memoryOmissions"))) != 1 {
		t.Fatal(selected, err)
	}
}

func TestCountedSelectionRequiresActualCountAndRejectsOversizedEssentials(t *testing.T) {
	messages := []any{New("role", "system", "content", "system"), New("role", "user", "content", "current")}
	failure := errors.New("tokenizer offline")
	if _, err := RollingCounted(messages, New("tokenLimit", 100), func([]any, []any) (float64, error) { return 0, failure }); !errors.Is(err, failure) {
		t.Fatal("tokenizer failure became an estimated budget", err)
	}
	if _, err := RollingCounted(messages, New("tokenLimit", 100), func([]any, []any) (float64, error) { return 100, nil }); err == nil {
		t.Fatal("oversized protected request accepted")
	}
	if _, err := RollingCounted(messages, New("tokenLimit", 100), nil); err == nil {
		t.Fatal("missing tokenizer accepted")
	}
}
