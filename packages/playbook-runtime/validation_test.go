package playbooks

import (
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDefinitionValidationAndExecutionPlanKeepInlineControlFlowAndInputs(t *testing.T) {
	raw := `{"id":"inline","name":"Inline","enabled":false,"schedule":null,"tags":["research","scheduled","  "],"cwd":"@/playbooks/artifacts/{{playbook-id}}","statePath":"@/playbooks/artifacts/inline/state.json","verbatimInputs":["prompt","entities","prompt"],"steps":[
 {"id":"fetch","type":"shell","dependsOn":["pick"],"timeout":45,"resumePolicy":"idempotent","idempotencyKey":"fetch:daily","config":{"command":"printf fixture","cwd":"@/","outputType":"json"}},
 {"id":"pick","type":"prompt","label":"Pick","config":{"prompt":"Pick one.","outputType":"json"}},
 {"id":"review","type":"magi","config":{"prompt":"Review it."}},
 {"id":"query","type":"tool","config":{"tool":"todo_query","args":{"query":{"text":"garden"}},"outputType":"json"}},
 {"id":"each","type":"loop","stepId":"pick","parseAs":"json-array","concurrency":1,"body":[{"id":"has-item","type":"condition","question":"Is there an item?","yes":[{"id":"run","type":"shell","config":{"command":"echo {{item}}"}}],"no":[]}]},
 {"id":"file-each","type":"loop","itemsFrom":"@/playbooks/artifacts/inline/items.json","parseAs":"json-array","body":[]},
 {"id":"retry","type":"until","maxIterations":5,"stopStepId":"validate","stopPath":"valid","stopEquals":true,"body":[{"id":"validate","type":"shell","config":{"command":"printf true","outputType":"json"}}]}]}`
	value, err := j.Decode([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	before := jsonText(value)
	validated, err := interpretationRequest(j.New("op", "validate", "args", []any{value}))
	if err != nil {
		t.Fatal(err)
	}
	p := object(validated)
	if jsonText(p.Get("tags")) != `["research","scheduled"]` || jsonText(p.Get("verbatimInputs")) != `["prompt","entities"]` || jsonText(value) != before {
		t.Fatal("Validation lost caller values or changed source", jsonText(p))
	}
	target := executionTarget(p)
	steps := array(target.Get("steps"))
	ids := []any{}
	for _, step := range steps {
		ids = append(ids, object(step).Get("id"))
	}
	if jsonText(ids) != `["pick","fetch","review","query","each","file-each","retry"]` || target.Get("cwd") != p.Get("cwd") || target.Get("statePath") != p.Get("statePath") {
		t.Fatal("Execution lost ordering or paths", jsonText(target))
	}
	fetch := object(steps[1])
	config := object(fetch.Get("config"))
	if fetch.Get("resumePolicy") != "idempotent" || fetch.Get("idempotencyKey") != "fetch:daily" || number(fetch.Get("timeout")) != 45 || number(config.Get("timeout")) != 45 || config.Get("cwd") != "@/" || config.Get("outputType") != "json" {
		t.Fatal("Shell execution metadata changed", jsonText(fetch))
	}
	if !j.DeepEqual(object(object(steps[3]).Get("config")).Get("args"), object(object(array(p.Get("steps"))[3]).Get("config")).Get("args")) {
		t.Fatal("Typed tool arguments changed")
	}
	loop := object(steps[4])
	condition := object(array(loop.Get("body"))[0])
	if number(object(loop.Get("config")).Get("concurrency")) != 1 || condition.Get("type") != "condition" || object(condition.Get("config")).Get("question") != "Is there an item?" || object(array(condition.Get("yes"))[0]).Get("type") != "shell" || len(array(condition.Get("no"))) != 0 {
		t.Fatal("Nested control flow changed", jsonText(loop))
	}
	if object(object(steps[5]).Get("config")).Get("itemsFrom") != "@/playbooks/artifacts/inline/items.json" || object(object(steps[6]).Get("config")).Get("stopEquals") != true {
		t.Fatal("File source or deterministic stop changed", jsonText(target))
	}
	if lint := lintDefinition(p); lint.Get("ok") != true {
		t.Fatal("Valid structured execution was rejected", jsonText(lint))
	}
}

func TestDefinitionValidationRejectsUnusableInputsWithActionableErrors(t *testing.T) {
	base := j.New("id", "demo", "name", "Demo", "enabled", false, "schedule", nil, "steps", []any{})
	for _, row := range []struct {
		patch *Object
		error string
	}{
		{j.New("steps", nil), "steps must be an array"}, {j.New("steps", j.New()), "steps must be an array"},
		{j.New("steps", []any{j.New("id", "one", "playbook", "legacy")}), "type must be"},
		{j.New("steps", []any{j.New("id", "one", "type", "playbook", "playbook", "legacy")}), "type must be"},
		{j.New("steps", []any{j.New("id", "query", "type", "tool", "config", j.New("tool", "todo_query", "args", []any{"A"}))}), "config.args must be an object"},
		{j.New("steps", []any{j.New("id", "store", "type", "shell", "resumePolicy", "sometimes", "config", j.New("command", "echo nope"))}), "resumePolicy must be"},
		{j.New("steps", []any{j.New("id", "each", "type", "loop", "body", []any{})}), "must set exactly one of stepId or itemsFrom"},
		{j.New("steps", []any{j.New("id", "each", "type", "loop", "stepId", "items", "itemsFrom", "@/items.json", "body", []any{})}), "must set exactly one of stepId or itemsFrom"},
		{j.New("steps", []any{j.New("id", "each", "type", "loop", "stepId", "items", "parseAs", "json", "body", []any{})}), `parseAs must be "lines" or "json-array"`},
		{j.New("steps", []any{j.New("id", "retry", "type", "until", "maxIterations", 5, "body", []any{})}), "must set condition or stopStepId"},
		{j.New("steps", []any{j.New("id", "retry", "type", "until", "maxIterations", 5, "stopStepId", "validate", "body", []any{})}), "stopEquals is required"},
		{j.New("steps", []any{j.New("id", "each", "type", "loop", "step_id", "collect", "body", []any{})}), "step_id is not supported"},
		{j.New("schedulePolicy", j.New("stale_after_seconds", 3600)), "schedulePolicy.stale_after_seconds is not supported"},
		{j.New("schedule_policy", j.New()), "playbook.schedule_policy is not supported"}, {j.New("schedul", "* * * * *"), "playbook.schedul is not supported"},
	} {
		t.Run(row.error, func(t *testing.T) {
			_, err := interpretationRequest(j.New("op", "validate", "args", []any{base.Copy().Merge(row.patch)}))
			if err == nil || !strings.Contains(err.Error(), row.error) {
				t.Fatal("Validation hid the repairable input error", err)
			}
		})
	}
	for _, value := range []any{nil, "prompt", []any{1}, []any{""}, []any{"bad-name"}} {
		_, err := interpretationRequest(j.New("op", "validate", "args", []any{base.Copy().Merge(j.New("verbatimInputs", value))}))
		if err == nil || !strings.Contains(err.Error(), "verbatimInputs must be an array of input names") {
			t.Fatal(value, err)
		}
	}
}

func TestDefinitionLintKeepsLoopDependenciesAndUntilBodyScopesDistinct(t *testing.T) {
	prompt := func(id string) *Object { return j.New("id", id, "type", "prompt", "config", j.New("prompt", id)) }
	for _, row := range []struct {
		steps []any
		error string
	}{
		{[]any{j.New("id", "each", "type", "loop", "stepId", "collect", "body", []any{prompt("extract")})}, `Loop "each" references missing source step "collect"`},
		{[]any{j.New("id", "retry", "type", "until", "maxIterations", 5, "stopStepId", "validate", "stopEquals", true, "body", []any{prompt("write")}), prompt("validate")}, `Until "retry" references missing body stop step "validate"`},
		{[]any{prompt("one").Merge(j.New("dependsOn", []any{"two"})), prompt("two").Merge(j.New("dependsOn", []any{"one"}))}, "cycle"},
	} {
		value, err := interpretationRequest(j.New("op", "validate", "args", []any{j.New("id", "demo", "name", "Demo", "enabled", false, "schedule", nil, "steps", row.steps)}))
		if err != nil {
			t.Fatal(err)
		}
		lint := lintDefinition(object(value))
		found := false
		for _, diagnostic := range array(lint.Get("errors")) {
			if strings.Contains(text(diagnostic), row.error) {
				found = true
			}
		}
		if lint.Get("ok") != false || !found {
			t.Fatal("Missing or mis-scoped reference was accepted", jsonText(lint))
		}

	}
}
