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
