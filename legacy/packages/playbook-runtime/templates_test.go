package playbooks

import (
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestStepTemplatesKeepQuotedValuesNestedItemsAndOptionalReferences(t *testing.T) {
	outputs := []any{[]any{"fetch", "hello world"}, []any{"my-step", "X"}, []any{"fetch.one", `{"title":"ExampleCompany","count":2}`}, []any{"query", `ExampleCompany "moat" $playbook`}, []any{"save-thesis", `{"memory":"ExampleCompany \"moat\"","tags":["a","b"]}`}, []any{"draft", "Keep {{literal}} in generated Markdown."}, []any{"date", "2026-05-01"}, []any{"item", "must not be used"}}
	stack := []any{`{"url":"https://example.com/x","title":"Foo","tags":["a","b"]}`, `{"symbol":"EXAMPLE.US","name":"ExampleCompany"}`, `{"region":"EU"}`}
	for _, row := range []struct {
		template, want string
		items          []any
	}{
		{"Got: {{fetch.output}}", "Got: hello world", nil},
		{"{{my-step.output}}", "X", nil},
		{"{{fetch.one.title}} / {{fetch.one.count.json}}", "ExampleCompany / 2", nil},
		{"q = {{query.json}}", `q = "ExampleCompany \"moat\" $playbook"`, nil},
		{"m = {{save-thesis.memory.json}}; t = {{save-thesis.tags.json}}", `m = "ExampleCompany \"moat\""; t = ["a","b"]`, nil},
		{"{{save-thesis.memory}}", `ExampleCompany "moat"`, nil},
		{"a={{missing.output?}} b={{missing.json?}}", `a= b=""`, nil},
		{"const content = {{draft.json}};", `const content = "Keep {{literal}} in generated Markdown.";`, nil},
		{"{{item}}", "raw-string", []any{"raw-string"}},
		{"{{item.tags}}", `["a","b"]`, stack},
		{"{{item.title.json}}", `"Foo"`, stack},
		{"{{item.json}}", `"{\"symbol\":\"EXAMPLE.US\"}"`, []any{`{"symbol":"EXAMPLE.US"}`}},
		{"x={{item.missing?}} y={{item.missing.json?}}", `x= y=""`, stack},
		{"{{outer.item.symbol}} — read {{item.url}}", "EXAMPLE.US — read https://example.com/x", stack},
		{"{{outer.outer.item.region}}", "EU", stack},
		{"{{outer.item}}", `{"symbol":"EXAMPLE.US","name":"ExampleCompany"}`, stack},
		{"{{date.output}} | {{item.url}} | {{outer.outer.item.region}}", "2026-05-01 | https://example.com/x | EU", stack},
	} {
		t.Run(row.template, func(t *testing.T) {
			value, err := interpretationRequest(j.New("op", "substitute", "args", []any{row.template, outputs, row.items}))
			if err != nil || value != row.want {
				t.Fatal(value, err, "want", row.want)
			}
		})
	}
	for _, row := range []struct {
		template string
		items    []any
	}{
		{"{{missing.output}}", nil}, {"{{missing.json}}", nil}, {"{{item}}", nil}, {"{{item.symbol}}", []any{"plain"}}, {"{{item.missing}}", stack}, {"{{outer.item.symbol}}", stack[:1]}, {"{{item.output}}", nil}, {"{{not-a-supported-token}}", nil},
	} {
		if _, err := interpretationRequest(j.New("op", "substitute", "args", []any{row.template, outputs, row.items})); err == nil {
			t.Fatal("Unresolved original reference silently disappeared", row.template)
		}
	}
}

func TestStepOutputRecoversJSONButKeepsExplicitArrayAndLineModes(t *testing.T) {
	for _, row := range []struct{ raw, want string }{
		{`{ "a": 1 }`, `{"a":1}`}, {`[1, 2, 3]`, `[1,2,3]`}, {"```json\n[{ \"a\": 1 }]\n```", `[{"a":1}]`}, {"```\n{ \"ok\": true }\n```", `{"ok":true}`},
		{`<think>plan</think>{"x":2}`, `{"x":2}`}, {"Here is JSON:\n{\"x\":2}", `{"x":2}`}, {"Here are queries:\n```json\n[\"a\",\"b\"]\n```", `["a","b"]`},
		{`{a: 1,}`, `{"a":1}`}, {`[1, 2,]`, `[1,2]`}, {"Here is JSON:\n{rating: 0.75, rationale: 'Strong moat',}", `{"rating":0.75,"rationale":"Strong moat"}`},
	} {
		value, err := interpretationRequest(j.New("op", "output", "args", []any{row.raw}))
		if err != nil || value != row.want {
			t.Fatal(row.raw, value, err)
		}
	}
	for _, raw := range []string{"", "   ", "No JSON here", "```json\n{\"x\":2\n```\nextra"} {
		if _, err := interpretationRequest(j.New("op", "output", "args", []any{raw})); err == nil {
			t.Fatal("Uninterpretable output was accepted", raw)
		}
	}
	if value := parseItems("alpha\n\n beta ", "lines"); jsonText(value.Get("items")) != `["alpha","beta"]` {
		t.Fatal(value)
	}
	if value := parseItems(`["a", {"b": 2}]`, "json-array"); jsonText(value.Get("items")) != `["a","{\"b\":2}"]` {
		t.Fatal(value)
	}
	for _, raw := range []string{`{"a":1}`, "a\nb"} {
		if _, err := interpretationRequest(j.New("op", "items", "args", []any{raw, "json-array"})); err == nil {
			t.Fatal("Explicit JSON-array mode silently fell back", raw)
		}
	}
}

func TestLoopSummariesStayReadableAndBounded(t *testing.T) {
	for _, row := range []struct {
		count float64
		want  string
	}{{0, "Completed 0 iterations"}, {1, "Completed 1 iteration"}, {17, "Completed 17 iterations"}, {1000000, "Completed 1000000 iterations"}} {
		if got := loopSummary(row.count, nil); got != row.want {
			t.Fatal(got)
		}
	}
	if got := loopSummary(2, []any{"first result", "second\nresult"}); got != "Completed 2 iterations:\n- 0: first result\n- 1: second result" {
		t.Fatal(got)
	}
	if got := loopSummary(1, []any{strings.Repeat("x", 1000)}); len(got) >= 320 || !strings.Contains(got, "...") {
		t.Fatal("Large output escaped bounded projection", len(got))
	}
}
