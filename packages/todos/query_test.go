package todos

import (
	"fmt"
	"reflect"
	"sort"
	"testing"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func TestDependencyIDSearchUsesDecimalNumbers(t *testing.T) {
	item := Object{"title": "Task", "description": "", "priority": "normal", "tags": []any{}, "dependencyIds": []any{float64(1000000), float64(9007199254740991)}, "metadata": Object{}, "dueAt": nil, "recurrence": nil, "archivedAt": nil}
	for _, query := range []string{"1000000", "9007199254740991"} {
		if !keywordMatcher(query)(item) {
			t.Error("dependency ID search lost", query)
		}
	}
}

func TestSearchKeepsUnicodeSeparatorsLiteral(t *testing.T) {
	item := Object{"title": "Task", "description": "", "priority": "normal", "tags": []any{}, "dependencyIds": []any{}, "metadata": Object{"note": "left\u2028middle\u2029right"}, "dueAt": nil, "recurrence": nil, "archivedAt": nil}
	for _, query := range []string{"u2028", "u2029"} {
		if keywordMatcher(query)(item) {
			t.Error("JSON escape became searchable", query)
		}
	}
	if !keywordMatcher("left middle right")(item) {
		t.Fatal("actual words lost")
	}
	item["metadata"] = Object{"note": `left\u2028right`}
	if !keywordMatcher("u2028")(item) {
		t.Fatal("literal backslash text changed")
	}
	for _, text := range []string{"\u2028", "\u2029", `\u2028`, `\\u2029`, "\\\u2028"} {
		encoded := jsonText(Object{"text": text})
		var decoded Object
		if err := decode([]byte(encoded), &decoded); err != nil || decoded["text"] != text {
			t.Fatal(encoded, decoded, err)
		}
		original := Object{"text": text, "nested": []any{Object{"note": "original"}}}
		copied := copyObject(original)
		if !reflect.DeepEqual(copied, original) {
			t.Fatal("cloning changed Unicode text", copied)
		}
		object(array(copied["nested"])[0])["note"] = "changed"
		if object(array(original["nested"])[0])["note"] != "original" {
			t.Fatal("clone shares nested values")
		}
	}
}

func TestSearchModesKeepTheirMeaning(t *testing.T) {
	h := newHarness(t)
	first := h.create(Object{"title": "Buy tomatoes and basil", "priority": "urgent", "metadata": Object{"note": "Ελιές\u2028cheese"}, "dueAt": "2026-11-06 09:05"})
	second := h.create(Object{"title": "Cheese", "description": "basil", "done": true})
	for _, test := range []struct {
		options Object
		ids     []any
	}{
		{Object{"query": " basil tomatoes "}, []any{first["id"]}},
		{Object{"query": "basil tomatoes", "displayQuery": "tomatoes and"}, []any{first["id"]}},
		{Object{"displayQuery": "basil tomatoes"}, []any{}},
		{Object{"query": "ΕΛΙΈΣ cheese"}, []any{first["id"]}},
		{Object{"displayQuery": "ΕΛΙΈΣ"}, []any{}},
		{Object{"query": "!!!"}, []any{first["id"], second["id"]}},
		{Object{"displayQuery": "!!!"}, []any{}},
		{Object{"query": "", "done": false}, []any{first["id"]}},
		{Object{"displayQuery": " \ufeffTOMATOES AND BASIL\ufeff "}, []any{first["id"]}},
		{Object{"displayQuery": "2026-11-06"}, []any{first["id"]}},
		{Object{"displayQuery": "09:05"}, []any{first["id"]}},
		{Object{"query": "urgent", "done": false}, []any{first["id"]}},
		{Object{"displayQuery": "urgent"}, []any{}},
	} {
		for _, op := range []string{"query", "page"} {
			result := h.must(op, Object{"options": test.options})
			if op == "page" {
				result = object(result)["items"]
			}
			ids := []any{}
			for _, item := range array(result) {
				ids = append(ids, object(item)["id"])
			}
			if !reflect.DeepEqual(ids, test.ids) {
				t.Fatalf("%s %v: got %v, want %v", op, test.options, ids, test.ids)
			}
		}
	}
	for _, test := range []struct {
		query string
		want  []bool
	}{
		{"ΕΛΙΈΣ cheese", []bool{true, false}},
		{" basil tomatoes ", []bool{true, false}},
		{"basil", []bool{true, true}},
		{"!!!", []bool{true, true}},
		{" ", []bool{true, true}},
	} {
		if got := h.must("matchesMany", Object{"items": []any{first, second}, "query": test.query}); !reflect.DeepEqual(got, test.want) {
			t.Fatalf("batch %q: got %v, want %v", test.query, got, test.want)
		}
	}
}

func TestPagesMatchFullQuery(t *testing.T) {
	h := newHarness(t)
	for i := 0; i < 17; i++ {
		h.create(Object{"title": fmt.Sprintf("Task %d", i), "sortOrder": float64(3 - i%4), "done": i%3 == 0, "archived": i%5 == 0, "metadata": Object{"nested": []any{"retained"}}})
	}
	for _, filter := range []Object{{}, {"archived": "all"}, {"archived": true}, {"done": true}, {"query": "Task 1"}} {
		want := array(h.must("query", Object{"options": filter}))
		for _, limit := range []float64{1, 3, 100} {
			options := copyObject(filter)
			options["limit"] = limit
			got := []any{}
			for {
				page := object(h.must("page", Object{"options": options}))
				got = append(got, array(page["items"])...)
				if page["nextCursor"] == nil {
					break
				}
				options["cursor"] = page["nextCursor"]
				if len(got) > len(want) {
					t.Fatal("paging repeated records", options)
				}
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("filters %v limit %v\ngot %s\nwant %s", filter, limit, jsonText(got), jsonText(want))
			}
		}
	}
}

func TestPendingRetainsStableCollationOrder(t *testing.T) {
	h := newHarness(t)
	for i, id := range []string{"z", "é", "e\u0301", "a", "10", "2"} {
		h.must("enqueue", Object{"event": Object{"id": id, "kind": "todo", "occurredAt": float64(1), "payload": Object{}}, "createdAt": float64(i / 3)})
	}
	ordered := []any{}
	if err := h.fs().outboxRecords(func(r Object) error { ordered = append(ordered, r); return nil }); err != nil {
		t.Fatal(err)
	}
	collator := collate.New(language.English)
	sort.SliceStable(ordered, func(i, j int) bool {
		a, b := object(ordered[i]), object(ordered[j])
		if a["createdAt"] != b["createdAt"] {
			return number(a["createdAt"]) < number(b["createdAt"])
		}
		return collator.CompareString(text(object(a["event"])["id"]), text(object(b["event"])["id"])) < 0
	})
	for _, limit := range []float64{1, 3, 6, 100} {
		got := h.must("pending", Object{"limit": limit})
		want := ordered[:min(int(limit), len(ordered))]
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("limit %v\ngot %s\nwant %s", limit, jsonText(got), jsonText(want))
		}
	}
}

func TestReorderingCompletedTodoDependenciesDoesNotRecheckCompletion(t *testing.T) {
	h := newHarness(t)
	a := h.create(Object{"title": "A", "done": true})
	b := h.create(Object{"title": "B", "done": true})
	item := h.create(Object{"title": "Completed", "done": true, "dependencyIds": []any{a["id"], b["id"]}})
	h.update(a["id"], Object{"done": false})
	reordered := []any{b["id"], a["id"]}
	updated := h.update(item["id"], Object{"dependencyIds": reordered})
	if updated["done"] != true || !reflect.DeepEqual(updated["dependencyIds"], reordered) {
		t.Fatal(updated)
	}
	c := h.create(Object{"title": "C"})
	h.assertError("update", Object{"id": item["id"], "patch": Object{"dependencyIds": []any{b["id"], c["id"]}}}, "blocked by incomplete dependencies")
}
