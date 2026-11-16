package domains

import (
	"math"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolArgumentsNormalizeEquivalentInputsWithoutChangingOpaqueValues(t *testing.T) {
	decode := func(text string) any {
		t.Helper()
		value, err := j.Decode([]byte(text))
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	schema := decode(`{"type":"object","properties":{"id":{"type":"integer"},"done":{"type":"boolean"},"label":{"type":"string"},"priority":{"type":"string","enum":["normal","high"]},"ids":{"type":"array","items":{"type":"integer"}},"tags":{"type":"array","items":{"type":"string"}},"metadata":{"type":"object"},"at":{"anyOf":[{"type":"object","properties":{"year":{"type":"integer"}}},{"type":"null"}]}}}`)
	for _, test := range []struct{ input, want string }{
		{`{"id":" 61 ","done":"True","priority":" HIGH ","label":"  draft  "}`, `{"id":61,"done":true,"priority":"high","label":"  draft  "}`},
		{`{"id":"+6.1e1","label":61}`, `{"id":61,"label":"61"}`},
		{`{"ids":"[\"61\",\"62\"]","at":"{\"year\":\"2026\"}","tags":"work"}`, `{"ids":[61,62],"at":{"year":2026},"tags":["work"]}`},
		{`{"ids":"61","tags":"[\"work\"]","at":null}`, `{"ids":[61],"tags":["work"],"at":null}`},
		{`{"tags":"1e3","id":"1.5","priority":"huge"}`, `{"tags":["1e3"],"id":1.5,"priority":"huge"}`},
		{`{"ids":"[\"61\"","at":"{\"year\":"}`, `{"ids":"[\"61\"","at":"{\"year\":"}`},
		{`{"metadata":{"id":"007","done":"False","nested":["61"]},"extra":"True","at":{"year":"2026"},"done":null}`, `{"metadata":{"id":"007","done":"False","nested":["61"]},"extra":"True","at":{"year":2026},"done":null}`},
	} {
		input := decode(test.input)
		before := string(j.Encode(input))
		if got := normalizeToolArguments(input, schema); !j.DeepEqual(got, decode(test.want)) || string(j.Encode(input)) != before {
			t.Fatal("normalization changed meaning or caller input", test.input, string(j.Encode(got)))
		}
	}
	for _, flag := range []struct {
		values []any
		want   bool
	}{
		{[]any{"false", "False", " FALSE ", "no", "off", "0", float64(0)}, false},
		{[]any{"true", "True", "yes", "on", "1", float64(1)}, true},
	} {
		for _, value := range flag.values {
			if got := normalizeToolArguments(j.New("done", value), schema); !j.DeepEqual(got, j.New("done", flag.want)) {
				t.Fatal("boolean representation changed", value, string(j.Encode(got)))
			}
		}
	}
	for _, value := range []any{"61abc", "", " ", "0x10", "Infinity", "NaN", "1e999", true, j.New(), []any{float64(61)}} {
		input := j.New("id", value)
		if got := normalizeToolArguments(input, schema); !j.DeepEqual(got, input) {
			t.Fatal("ambiguous number silently changed", string(j.Encode(got)))
		}
	}
	for _, value := range []any{"maybe", "", "2", float64(2), j.New(), []any{}} {
		input := j.New("done", value)
		if got := normalizeToolArguments(input, schema); !j.DeepEqual(got, input) {
			t.Fatal("ambiguous boolean silently changed", string(j.Encode(got)))
		}
	}
	for _, test := range []struct{ schema, input, want string }{
		{`{"type":"object","properties":{"id":{"type":["number","string"]},"flag":{"anyOf":[{"type":"number"},{"type":"boolean"}]},"state":{"oneOf":[{"type":"string","enum":["active"]},{"type":"string","enum":["archived"]}]}}}`, `{"id":"007","flag":"1","state":"ARCHIVED"}`, `{"id":"007","flag":"1","state":"archived"}`},
		{`{"type":"object","$defs":{"step":{"type":"object","properties":{"timeout":{"type":"number"},"enabled":{"type":"boolean"}}}},"properties":{"steps":{"type":"array","items":{"$ref":"#/$defs/step"}},"limits":{"type":"object","additionalProperties":{"type":"integer"}}}}`, `{"steps":[{"timeout":"0.5","enabled":"False"}],"limits":{"work":"10"}}`, `{"steps":[{"timeout":0.5,"enabled":false}],"limits":{"work":10}}`},
		{`{"allOf":[{"type":"object","properties":{"id":{"type":"integer"}}},{"type":"object","properties":{"done":{"type":"boolean"}}}]}`, `{"id":"61","done":"False"}`, `{"id":61,"done":false}`},
	} {
		if got := normalizeToolArguments(decode(test.input), decode(test.schema)); !j.DeepEqual(got, decode(test.want)) {
			t.Fatal("schema composition changed", string(j.Encode(got)))
		}
	}
	input := j.New("numbers", []any{math.NaN(), math.Inf(1), math.Copysign(0, -1)})
	got := objectValue(normalizeToolArguments(input, j.New("type", "object", "properties", j.New())))
	numbers := values(got.Get("numbers"))
	if len(numbers) != 3 || !math.IsNaN(numbers[0].(float64)) || !math.IsInf(numbers[1].(float64), 1) || !math.Signbit(numbers[2].(float64)) {
		t.Fatal("native values were flattened before physical codec")
	}
}

func TestExecutionPoliciesCoverCurrentToolsAndKeepResourceOwnersDistinct(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	policies, err := h.executionPolicies()
	if err != nil {
		t.Fatal(err)
	}
	entries, err := h.toolEntries()
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range entries {
		name := stringValue(objectValue(value).Get("name"))
		if !policies.Has(name) {
			t.Fatal("registered tool lacks execution policy", name)
		}
		definition, err := h.toolDefinition(objectValue(value), j.New("skills", []any{j.New("name", "fixture", "id", "fixture")}, "agentAvailable", true), "user-1")
		if err != nil {
			t.Fatal(err)
		}
		if toolProperties(definition).Has("_execution") {
			t.Fatal("scheduler controls leaked into business schema", name)
		}
	}
	resource := func(name, user string) any {
		return conversations.ExecutionResources(objectValue(policies.Get(name)), user)
	}
	if j.DeepEqual(resource("generate_speech", "user-1"), resource("generate_image", "user-1")) || !j.DeepEqual(resource("mcp__firefox__click_by_uid", "user-1"), resource("mcp__firefox__navigate_page", "other")) || j.DeepEqual(resource("write_file", "user-1"), resource("write_file", "other")) {
		t.Fatal("resource owners lost host/profile separation")
	}
	for _, user := range []string{"user-1", "other"} {
		if !j.DeepEqual(resource("transcribe_audio", user), []any{"host:asr-files"}) || len(resource("listen_to_speech", user).([]any)) != 0 {
			t.Fatal("ASR incorrectly acquired the media GPU", user)
		}
	}
	for _, mode := range []string{"wait", "async", "later"} {
		reply, err := conversations.Run(j.New("op", "workflow", "command", "split-execution", "args", j.New("_execution", j.New("mode", mode))))
		if err == nil && objectValue(reply).Get("error") == nil {
			t.Fatal("removed execution mode returned", mode)
		}
	}
	for _, execution := range []any{j.New("depends_on", "job-1"), j.New("retry", true)} {
		reply, err := conversations.Run(j.New("op", "workflow", "command", "split-execution", "args", j.New("_execution", execution)))
		if err == nil && objectValue(reply).Get("error") == nil {
			t.Fatal("invalid execution control became business input", string(j.Encode(reply)))
		}
	}
	reply, err := conversations.Run(j.New("op", "workflow", "command", "split-execution", "args", j.New("text", "hello", "_execution", j.New("depends_on", []any{"job-1"}))))
	want := j.New("args", j.New("text", "hello"), "options", j.New("depends_on", []any{"job-1"}))
	if err != nil || objectValue(reply).Get("error") != nil || !j.DeepEqual(objectValue(reply).Get("value"), want) {
		t.Fatal("dependency controls leaked into provider arguments", string(j.Encode(reply)), err)
	}
}

func TestToolOutputLimitPreservesBoundaryAndCountsUTF16(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	text := "A😀"
	if reply := h.limitToolResult(j.New("result", text, "limit", float64(3))); reply.Get("result") != text {
		t.Fatal("boundary output was omitted", string(j.Encode(reply)))
	}
	reply := h.limitToolResult(j.New("result", text, "limit", float64(2)))
	limited := stringValue(reply.Get("result"))
	for _, part := range []string{"Tool output omitted because it was too large.", "Size: 3 characters.", "Limit: 2 characters."} {
		if reply.Has("error") || !strings.Contains(limited, part) {
			t.Fatal("omission diagnostic lost original bounds", string(j.Encode(reply)))
		}
	}
}
