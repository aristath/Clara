package conversations

import (
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func workflowContractJob(t *testing.T, root, name string, args *Object) *Object {
	t.Helper()
	input := jobTestInput().Merge(New("name", name, "args", args, "resources", []any{}))
	job := obj(jobTestValue(t, root, "create", input))
	jobTestValue(t, root, "claim", job.Get("id"))
	jobTestValue(t, root, "pending", job.Get("id"), []any{New("kind", "workflow", "id", job.Get("id"))}, New("ok", true, "text", "Completed"))
	return job
}

func workflowContractRows(t *testing.T, root string, job *Object) []any {
	t.Helper()
	return arr(jobTestValue(t, root, "workflowStore", New("id", job.Get("id"), "command", "list", "limit", -1)))
}

func workflowContractPlan(t *testing.T, root string, job *Object) *Object {
	t.Helper()
	return obj(jobTestValue(t, root, "workflowPlan", New("id", job.Get("id"), "userId", "user-1")))
}

func TestWorkflowTypedInputsAndInvalidSpecifications(t *testing.T) {
	context := New("item", New("id", 12, "payload", []any{true, New("a", 3)}), "index", 2, "previous", New("data", New("cursor", "next")))
	input := New("id", New("$loop", "item.id"), "payload", New("$loop", "item.payload"), "cursor", New("$loop", "previous.data.cursor"), "index", New("$loop", "index"), "literal", "{{item}}")
	value, err := workflowCalculate("substitute", New("value", input, "context", context))
	if err != nil || !j.DeepEqual(value, New("id", 12, "payload", []any{true, New("a", 3)}, "cursor", "next", "index", 2, "literal", "{{item}}")) {
		t.Fatal("typed substitution changed input", string(Encode(value)), err)
	}
	value, err = workflowCalculate("render", New("prompt", "Process {{item.id}} at {{index}}: {{item.payload}}", "context", context))
	if err != nil || value != `Process 12 at 2: [true,{"a":3}]` {
		t.Fatal("prompt rendering changed values", value, err)
	}
	if _, err = workflowCalculate("substitute", New("value", New("$loop", "item.missing"), "context", context)); err == nil {
		t.Fatal("missing typed value became an empty input")
	}
	for _, input := range []struct {
		name string
		args *Object
	}{
		{"foreach", New("items", New(), "body", New("tool", "read_file"))},
		{"foreach", New("items", []any{}, "body", New("tool", "read_file", "prompt", "both"))},
		{"foreach", New("items", []any{}, "concurrency", 0, "body", New("prompt", "work"))},
		{"foreach", New("items", []any{}, "concurrency", 65, "body", New("prompt", "work"))},
		{"foreach", New("items", []any{1, 2}, "concurrency", 2, "body", New("prompt", "{{previous}}"))},
		{"repeat", New("count", 1.5, "body", New("prompt", "work"))},
		{"repeat", New("until", New("path", "data.done", "equals", true), "body", New("prompt", "work"))},
		{"repeat", New("count", 1, "until", New("path", "data.done", "equals", true), "max_iterations", 2, "body", New("prompt", "work"))},
		{"repeat", New("count", 1, "interval_seconds", -1, "body", New("prompt", "work"))},
		{"spawn_clara_agent", New("tool", "read_file")},
	} {
		if _, err := workflowCalculate("parse", New("name", input.name, "args", input.args)); err == nil {
			t.Fatal("invalid specification accepted", input.name, string(Encode(input.args)))
		}
	}
	for _, value := range []any{[]any{1, true}, "A😀", float64(3), false} {
		root := jobTestRoot(t)
		job := workflowContractJob(t, root, "foreach", New("items", []any{value}, "body", New("tool", "fixture", "args", New("$loop", "item"))))
		workflowContractPlan(t, root, job)
		children := arr(jobTestValue(t, root, "children", job.Get("id")))
		if len(children) != 1 {
			t.Fatal("typed-root admission failed", string(Encode(children)))
		}
		child := obj(jobTestValue(t, root, "get", obj(children[0]).Get("id")))
		expected := New()
		switch value.(type) {
		case []any:
			expected = New("0", 1, "1", true)
		case string:
			expected = New("0", "A", "1", j.FromUnits([]uint16{0xd83d}), "2", j.FromUnits([]uint16{0xde00}))
		}
		if !j.DeepEqual(child.Get("args"), expected) {
			t.Fatal("typed-root object rest changed", string(Encode(child)))
		}
	}
}

func TestWorkflowConcurrencyRecoveryAndUnknownOutcome(t *testing.T) {
	root := jobTestRoot(t)
	job := workflowContractJob(t, root, "foreach", New("items", []any{1, 2, 3}, "concurrency", "2", "body", New("tool", "mutation", "args", New("value", New("$loop", "item")))))
	workflowContractPlan(t, root, job)
	rows := workflowContractRows(t, root, job)
	if len(rows) != 2 {
		t.Fatal("concurrency changed", string(Encode(rows)))
	}
	first, second := obj(rows[0]).Get("childId"), obj(rows[1]).Get("childId")
	child := obj(jobTestValue(t, root, "get", first))
	owner := obj(child.Get("owner"))
	if owner.Get("parentJobId") != job.Get("id") || owner.Get("sessionId") != "chat" || owner.Get("workspace") != "/workspace" || owner.Get("runId") != job.Get("id") || obj(child.Get("args")).Get("value") != float64(1) {
		t.Fatal("child scope changed", string(Encode(child)))
	}
	jobTestValue(t, root, "finish", first, "succeeded", New("ok", true, "text", "Saved once"))
	jobTestValue(t, root, "close")
	workflowContractPlan(t, root, job)
	rows = workflowContractRows(t, root, job)
	if len(rows) != 3 || obj(rows[0]).Get("childId") != first || obj(rows[1]).Get("childId") != second {
		t.Fatal("reopen repeated accepted children", string(Encode(rows)))
	}
	third := obj(rows[2]).Get("childId")
	// Lose only the parent's link, as after interruption between acceptance and publication.
	jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New("iterations/2/meta.json", New("index", 2, "status", "queued", "hasResult", false, "updatedAt", 1700000000000)))
	workflowContractPlan(t, root, job)
	rows = workflowContractRows(t, root, job)
	if obj(rows[2]).Get("childId") != third || len(arr(jobTestValue(t, root, "children", job.Get("id")))) != 3 {
		t.Fatal("lost reply repeated admission")
	}
	jobTestValue(t, root, "finish", second, "unknown", New("ok", false, "text", "Interrupted action", "data", New("outcomeUnknown", true)))
	jobTestValue(t, root, "finish", third, "succeeded", New("ok", true, "text", "Completed"))
	result := obj(workflowContractPlan(t, root, job).Get("result"))
	if result.Get("ok") != false || obj(result.Get("data")).Get("outcomeUnknown") != true || obj(result.Get("data")).Get("completed") != float64(3) {
		t.Fatal("uncertain outcome became success or replay", string(Encode(result)))
	}
}

func TestWorkflowRepeatResultsConditionsAndFailurePolicies(t *testing.T) {
	for _, onError := range []string{"stop", "continue"} {
		t.Run(onError, func(t *testing.T) {
			root := jobTestRoot(t)
			job := workflowContractJob(t, root, "repeat", New("count", "2", "on_error", onError, "body", New("tool", "fixture", "args", New("previous", New("$loop", "previous")))))
			workflowContractPlan(t, root, job)
			row := obj(workflowContractRows(t, root, job)[0])
			failed := New("ok", false, "text", "Useful partial output", "attachments", []any{New("assetId", "saved")})
			jobTestValue(t, root, "finish", row.Get("childId"), "failed", failed)
			plan := workflowContractPlan(t, root, job)
			if onError == "continue" {
				rows := workflowContractRows(t, root, job)
				if len(rows) != 2 {
					t.Fatal("continued repeat did not admit next slot")
				}
				child := obj(jobTestValue(t, root, "get", obj(rows[1]).Get("childId")))
				if !j.DeepEqual(obj(child.Get("args")).Get("previous"), failed) {
					t.Fatal("repeat lost exact previous output")
				}
				jobTestValue(t, root, "finish", child.Get("id"), "succeeded", New("ok", true, "text", "Completed"))
				plan = workflowContractPlan(t, root, job)
			}
			result := obj(plan.Get("result"))
			if result.Get("ok") != false || result.Get("text") != "Loop completed with unsuccessful iterations." || obj(result.Get("data")).Get("failed") != float64(1) || !j.DeepEqual(result.Get("attachments"), failed.Get("attachments")) {
				t.Fatal("repeat lost failure or media", string(Encode(result)))
			}
			if len(arr(jobTestValue(t, root, "failures"))) != 0 {
				t.Fatal("child produced extra failure continuation")
			}
		})
	}
	for _, met := range []bool{false, true} {
		root := jobTestRoot(t)
		job := workflowContractJob(t, root, "repeat", New("until", New("path", "data.done", "equals", true), "max_iterations", 3, "body", New("tool", "fixture")))
		limit := 3
		if met {
			limit = 2
		}
		for index := 0; index < limit; index++ {
			workflowContractPlan(t, root, job)
			rows := workflowContractRows(t, root, job)
			jobTestValue(t, root, "finish", obj(rows[index]).Get("childId"), "succeeded", New("ok", true, "text", "Completed", "data", New("done", met && index == 1)))
		}
		result := obj(workflowContractPlan(t, root, job).Get("result"))
		if result.Get("ok") != met || obj(result.Get("data")).Get("condition_met") != met || obj(result.Get("data")).Get("completed") != float64(limit) {
			t.Fatal("conditional repeat changed", string(Encode(result)))
		}
	}
}

func TestWorkflowMagiPreservesIndependentReviewsAndVerifiesVerdict(t *testing.T) {
	for _, mode := range []string{"complete", "contradictory", "incomplete", "failed"} {
		t.Run(mode, func(t *testing.T) {
			root := jobTestRoot(t)
			prompt := "Full proposal {{item}} " + strings.Repeat("original details ", 4000)
			job := workflowContractJob(t, root, "consult_magi", New("prompt", prompt, "reasoning_effort", "xhigh"))
			responses := []string{"Analysis one.\nVOTE: APPROVE\r\nREASONING: Preserved.", "Analysis two.\nVOTE: reject\nREASONING: Original dissent.", "Analysis three.\nVOTE: approve\nREASONING: Coherent."}
			for index, name := range []string{"magi-melchior", "magi-balthasar", "magi-caspar", "magi"} {
				plan := workflowContractPlan(t, root, job)
				if index == 3 && (mode == "incomplete" || mode == "failed") {
					result := obj(plan.Get("result"))
					if result.Get("ok") != false || obj(result.Get("data")).Get("decision") != "error" || len(workflowContractRows(t, root, job)) != 3 {
						t.Fatal("incomplete reviewer became a vote", string(Encode(result)))
					}
					return
				}
				rows := workflowContractRows(t, root, job)
				if len(rows) != index+1 {
					t.Fatal("MAGI reviews did not run sequentially")
				}
				child := obj(jobTestValue(t, root, "get", obj(rows[index]).Get("childId")))
				args := obj(child.Get("args"))
				if child.Get("name") != "spawn_agent" || args.Get("agent") != name || args.Get("reasoning_effort") != "xhigh" {
					t.Fatal("reviewer identity changed", string(Encode(child)))
				}
				text := "CONSENSUS: approve\nTALLY: 2/3"
				if index < 3 {
					if args.Get("prompt") != prompt {
						t.Fatal("reviewer saw altered source or another review")
					}
					text = responses[index]
				} else {
					reviews := []any{}
					for n, reviewer := range workflowReviewers {
						reviews = append(reviews, New("agent", reviewer, "response", responses[n]))
					}
					decoded, err := j.Decode([]byte(str(args.Get("prompt"))))
					if err != nil || !j.DeepEqual(decoded, New("reviews", reviews)) {
						t.Fatal("aggregator lost complete original reviews", err)
					}
					if mode == "contradictory" {
						text = "CONSENSUS: reject\nTALLY: 1/3"
					}
				}
				status := "succeeded"
				if index == 1 && mode == "incomplete" {
					text = "VOTE: maybe\nREASONING: Uncertain."
				}
				if index == 1 && mode == "failed" {
					status, text = "failed", "Model unavailable"
				}
				jobTestValue(t, root, "finish", child.Get("id"), status, New("ok", status == "succeeded", "text", text))
				jobTestValue(t, root, "close")
			}
			result := obj(workflowContractPlan(t, root, job).Get("result"))
			if result.Get("ok") != (mode == "complete") {
				t.Fatal("MAGI verdict did not match saved votes", string(Encode(result)))
			}
			if mode == "complete" && obj(result.Get("data")).Get("decision") != "approve" {
				t.Fatal("valid majority changed")
			}
			if mode == "contradictory" && !strings.Contains(str(result.Get("text")), "did not match") {
				t.Fatal("contradictory aggregator was applied")
			}
		})
	}
}
