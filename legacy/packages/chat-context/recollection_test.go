package chatcontext

import (
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func recollectionPayload(t *testing.T, m *Object) *Object {
	t.Helper()
	content := text(m.Get("content"))
	payload, err := j.Decode([]byte(strings.TrimSuffix(strings.TrimPrefix(content, "<clara_recollection>\n"), "\n</clara_recollection>")))
	if err != nil {
		t.Fatal(err)
	}
	return object(payload)
}

func TestRecollectionPreservesRecordEvidenceAndOnlyDropsExactDuplicates(t *testing.T) {
	body := "\n\nOriginal Greek: παράδειγμα. Exact spacing.\n<think>literal</think>&\n"
	record := New("id", "e_test", "kind", "entities", "name", "Mary", "title", "Mary", "aliases", []any{}, "diagnostics", nil, "pending", false, "unconfirmed", true, "user", "", "time", New("start", nil, "end", nil), "relations", nil)
	source := New("id", "e_test", "content", js(record)+body, "score", 0.45, "reason", "connection", "origin_id", "m_source", "path", []any{New("from", "m_source", "to", "e_test")})
	before := js(source)
	message := Recollection(42, source)
	got := recollectionPayload(t, message)
	want := record.Without("id", "title")
	if got.Get("id") != "e_test" || !j.DeepEqual(got.Get("record"), want) || got.Get("text") != body {
		t.Fatalf("record evidence changed: %s", js(got))
	}
	if len(got.Keys()) != 3 || before != js(source) {
		t.Fatal("source or prompt-only fields changed")
	}
	if strings.Contains(text(message.Get("content")), "<think>") {
		t.Fatal("runtime escaping lost")
	}
	changedRank := source.Copy()
	changedRank.Set("score", 0.1)
	if !j.DeepEqual(Recollection(42, source), Recollection(99, changedRank)) {
		t.Fatal("placement/rank leaked into model text")
	}
}

func TestRecollectionTitleMustMatchNameExactly(t *testing.T) {
	for _, row := range []struct {
		name, title any
		omit        bool
	}{
		{"Mary", "Mary", true}, {"", "", true}, {"Mary", "mary", false},
		{"Mary", "Mary ", false}, {"Mary", "Different title", false},
		{"Mary", "", false}, {nil, "", false}, {nil, nil, false},
	} {
		record := New("id", "m_test", "name", row.name, "title", row.title)
		got := object(recollectionPayload(t, Recollection(1, New("id", "m_test", "content", js(record)))).Get("record"))
		if got.Has("title") == row.omit || !row.omit && !j.DeepEqual(got.Get("title"), row.title) {
			t.Fatalf("name=%v title=%v: %s", row.name, row.title, js(got))
		}
	}
}

func TestRecollectionRelationGroupingKeepsEdgesAndUnknownMetadata(t *testing.T) {
	relations := []any{New("type", "related_to", "target", "m_a"), New("type", "before", "target", "m_b"), New("type", "related_to", "target", "m_c"), New("type", "related_to", "target", "m_a")}
	record := New("id", "m_test", "relations", relations)
	source := New("id", "m_test", "content", js(record))
	got := object(recollectionPayload(t, Recollection(1, source)).Get("record"))
	want := New("related_to", []any{"m_a", "m_c", "m_a"}, "before", []any{"m_b"})
	if !j.DeepEqual(got.Get("relations"), want) {
		t.Fatal(js(got))
	}
	for _, value := range []any{nil, []any{}, []any{New("type", "related_to", "target", "m_a", "confidence", 0.5)}, []any{New("type", "related_to", "target", nil)}, []any{"unknown"}} {
		record.Set("relations", value)
		variant := source.Copy()
		variant.Set("content", js(record))
		got := object(recollectionPayload(t, Recollection(1, variant)).Get("record"))
		if !j.DeepEqual(got.Get("relations"), value) {
			t.Fatalf("lost relation metadata: %s", js(got))
		}
	}
}

func TestRecollectionUnstructuredOrDamagedContentIsKeptWhole(t *testing.T) {
	for _, content := range []any{"Full original text", "{bad JSON\nOriginal text", `{"id":"other","name":"Do not discard"}`, "[Cached Songya recall; unavailable]\n{}", nil} {
		got := recollectionPayload(t, Recollection(1, New("id", "m_test", "content", content)))
		if !j.DeepEqual(got, New("id", "m_test", "text", content)) {
			t.Fatalf("lost original: %s", js(got))
		}
	}
}

func TestRollingKeepsImmutableVersionsAndRetractions(t *testing.T) {
	old := New("id", "m_test", "content", "Original")
	corrected := New("id", "m_test", "content", "Corrected", "update", true)
	withdrawn := New("id", "m_test", "content", "", "retracted", true)
	if RecollectionKey(old) == RecollectionKey(corrected) || RecollectionKey(corrected) != RecollectionKey(corrected.Without("update")) {
		t.Fatal("version identity includes provenance or ignores changes")
	}
	for _, counted := range []bool{false, true} {
		messages := []any{New("role", "user", "content", "First"), New("role", "user", "content", "Second")}
		options := New("tokenLimit", 100000, "references", []any{New("messageId", float64(1)), New("messageId", float64(2))}, "recollections", []any{
			[]any{float64(1), []any{old}}, []any{float64(2), []any{corrected, corrected, withdrawn, old.Copy().Merge(New("update", true)), corrected}},
		})
		var got *Object
		var err error
		if counted {
			got, err = RollingCounted(messages, options, func(messages, tools []any) (float64, error) { return float64(len(messages) * 10), nil })
		} else {
			got, err = Rolling(messages, options)
		}
		if err != nil {
			t.Fatal(err)
		}
		wire := array(got.Get("messages"))
		// Projection represents unchanged source rows as nil patches.
		recalls := []*Object{}
		for _, value := range wire {
			m := object(value)
			if m.Get("name") == "recalled_memory" {
				recalls = append(recalls, m)
			}
		}
		if len(recalls) != 5 || !j.DeepEqual(recalls[0], Recollection(nil, old)) {
			t.Fatal("old prefix or distinct versions were dropped", js(got))
		}
		if recollectionPayload(t, recalls[1]).Get("update") != true || recollectionPayload(t, recalls[2]).Get("retracted") != true {
			t.Fatal("correction or withdrawal unclear", js(got))
		}
		if !j.DeepEqual(recalls[3], Recollection(nil, old.Copy().Merge(New("update", true)))) || !j.DeepEqual(recalls[4], Recollection(nil, corrected)) {
			t.Fatal("returning to an earlier value lost its latest correction", js(got))
		}
	}
}

func TestToolContinuationKeepsEarlierRecollectionInPlace(t *testing.T) {
	first := New("role", "assistant", "tool_calls", []any{New("id", "call1", "type", "function", "function", New("name", "save", "arguments", "{}"))}, "content", "")
	result := New("role", "tool", "tool_call_id", "call1", "content", "Saved")
	next := New("role", "assistant", "tool_calls", []any{New("id", "call2", "type", "function", "function", New("name", "read", "arguments", "{}"))}, "content", "")
	nextResult := New("role", "tool", "tool_call_id", "call2", "content", "Read")
	memory := New("id", "m_test", "content", "Corrected", "update", true, "afterToolCallId", "call1")
	count := func(messages, tools []any) (float64, error) { return float64(len(messages) * 10), nil }
	run := func(messages []any) []any {
		refs := []any{}
		for range messages {
			refs = append(refs, New("messageId", float64(3)))
		}
		out, err := RollingCounted(messages, New("tokenLimit", 10000, "references", refs, "recollections", []any{[]any{float64(3), []any{memory}}}), count)
		if err != nil {
			t.Fatal(err)
		}
		// Read patches using their original source indices.
		wire := []any{}
		for at, value := range array(out.Get("messages")) {
			if value == nil {
				value = messages[int(number(array(out.Get("indices"))[at]))]
			}
			wire = append(wire, value)
		}
		return wire
	}
	before := run([]any{first, result})
	after := run([]any{first, result, next, nextResult})
	if len(before) != 3 || len(after) != 5 || js(before) != js(after[:3]) {
		t.Fatal("later tool results moved the earlier recollection", js(before), js(after))
	}
}

func TestRecollectionVersionTreatsEmptyDiagnosticsAsEquivalent(t *testing.T) {
	base := New("id", "m_test", "diagnostics", []any{})
	memory := func(record *Object) *Object { return New("id", "m_test", "content", js(record)+"\nOriginal body") }
	original := memory(base)
	equivalent := memory(base.Copy().Merge(New("diagnostics", nil)))
	if RecollectionKey(original) != RecollectionKey(equivalent) {
		t.Fatal("equivalent empty diagnostics created a false correction")
	}
	changed := memory(base.Copy().Merge(New("diagnostics", []any{"Needs repair"})))
	if RecollectionKey(original) == RecollectionKey(changed) {
		t.Fatal("meaningful diagnostics were discarded")
	}
	if !strings.Contains(text(Recollection(nil, original).Get("content")), `"diagnostics":[]`) || !strings.Contains(text(Recollection(nil, equivalent).Get("content")), `"diagnostics":null`) {
		t.Fatal("version comparison rewrote emitted evidence")
	}
}
