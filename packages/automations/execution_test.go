package automations

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExecutionPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/execution-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range arr(obj(value).Get("cases")) {
		row := obj(value)
		rule := obj(row.Get("rule"))
		t.Run(text(rule.Get("authority"))+"/"+text(obj(rule.Get("action")).Get("kind"))+"/"+text(row.Get("operation")), func(t *testing.T) {
			engine := NewEngine()
			defer engine.Close()
			executor := engine.executor
			scope := newObject("directory", t.TempDir(), "calendarConfig", "../../data/calendar.json", "now", float64(20000))
			_, err := engine.Run(scope.Copy().Merge(newObject("op", "ruleCreate", "input", rule, "now", float64(1000))))
			if err != nil {
				t.Fatal(err)
			}
			calls := []any{}
			call := func(_ context.Context, _ string, kind string, input *Object) (any, error) {
				if kind == "todo_create" {
					calls = append(calls, newObject("kind", kind, "input", input.Get("input"), "context", input.Get("context")))
					return newObject("id", float64(91)), nil
				}
				calls = append(calls, newObject("kind", kind, "input", input))
				if row.Get("operation") == "failure" && len(calls) == 1 {
					return nil, errors.New("Core unavailable")
				}
				if kind == "ask_clara" {
					return "  Clara's answer  ", nil
				}
				return float64(41), nil
			}
			ctx := context.Background()
			first, err := executor.Evaluate(ctx, scope, obj(row.Get("event")), call)
			if err != nil {
				t.Fatal(err)
			}
			runID := text(obj(arr(obj(first).Get("runs"))[0]).Get("id"))
			results := []any{first}
			if !row.Has("operation") {
				duplicate, err := executor.Evaluate(ctx, scope, obj(row.Get("event")), call)
				if err != nil {
					t.Fatal(err)
				}
				results = append(results, duplicate)
				if rule.Get("authority") == "preparation" || rule.Get("authority") == "confirmation" {
					for _, resume := range []bool{false, true} {
						result, err := executor.Approve(ctx, scope, runID, "user-1", resume, call)
						if err != nil {
							t.Fatal(err)
						}
						results = append(results, result)
					}
				}
			} else {
				var result any
				switch row.Get("operation") {
				case "deny":
					result, err = engine.Run(scope.Copy().Merge(newObject("op", "runDeny", "id", runID, "actor", "user-1")))
				case "cancel":
					result, err = executor.Cancel(scope, runID, "user-1")
				}
				if err != nil {
					t.Fatal(err)
				}
				if result != nil {
					results = append(results, result)
				}
			}
			for _, pair := range []struct {
				name             string
				actual, expected any
			}{{"calls", calls, row.Get("calls")}, {"results", results, row.Get("results")}} {
				actual := strings.ReplaceAll(string(j.Encode(pair.actual)), runID, "RUN")
				decoded, err := j.Decode([]byte(actual))
				if err != nil {
					t.Fatal(err)
				}
				got, _ := canonical(decoded)
				want, _ := canonical(pair.expected)
				if got != want {
					t.Fatalf("%s:\n got %s\nwant %s", pair.name, actual, j.Encode(pair.expected))
				}
			}
		})
	}
}

func TestReturnedAnswerSurvivesWorkerReplacement(t *testing.T) {
	for _, returned := range []bool{true, false} {
		t.Run(map[bool]string{true: "returned", false: "uncertain"}[returned], func(t *testing.T) {
			scope := newObject("directory", t.TempDir(), "handle", "core", "calendarConfig", "../../data/calendar.json")
			engine := NewEngine()
			rule := newObject("id", "11111111-1111-4111-8111-111111111111", "name", "Ask", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "ask_clara", "prompt", "Explain"), "authority", "execution")
			event := newObject("id", "event-1", "kind", "clara", "occurredAt", float64(1000), "payload", newObject("eventType", "chat.finished"))
			must := func(op string, args *Object) any {
				t.Helper()
				value, err := engine.Run(scope.Copy().Merge(args).Merge(newObject("op", op)))
				if err != nil {
					t.Fatal(err)
				}
				return value
			}
			must("ruleCreate", newObject("input", rule))
			begun := obj(must("runBegin", newObject("ruleId", rule.Get("id"), "eventId", event.Get("id"), "payload", storedPayload(event, text(rule.Get("id"))))))
			id := text(obj(begun.Get("run")).Get("id"))
			for _, kind := range []string{"core-action", "clara-answer"} {
				must("effectBegin", newObject("runId", id, "kind", kind))
			}
			if err := engine.Close(); err != nil {
				t.Fatal(err)
			}
			engine = NewEngine()
			defer engine.Close()
			ctx := context.Background()
			if returned {
				if err := engine.executor.returned(ctx, scope.Copy().Merge(newObject("id", executionKey(scope, id+":answer"), "value", "Saved answer"))); err != nil {
					t.Fatal(err)
				}
			}
			models, notices := 0, 0
			call := func(_ context.Context, _ string, kind string, _ *Object) (any, error) {
				if kind == "ask_clara" {
					models++
					return "Replayed answer", nil
				}
				notices++
				return float64(41), nil
			}
			scope.Set("resumeInterrupted", true)
			result, err := engine.executor.Evaluate(ctx, scope, event, call)
			if err != nil {
				t.Fatal(err)
			}
			run := obj(arr(obj(result).Get("runs"))[0])
			if models != 0 || notices != 1 {
				t.Fatalf("Repeated model request or lost notice: %d %d", models, notices)
			}
			if returned {
				if run.Get("status") != "executed" || obj(run.Get("result")).Get("response") != "Saved answer" {
					t.Fatalf("Lost saved answer: %s", j.Encode(run))
				}
			} else if run.Get("status") != "failed" || run.Get("error") != "automation_clara_answer_outcome_uncertain" {
				t.Fatalf("Lost uncertainty: %s", j.Encode(run))
			}
		})
	}
}

func TestCancelledAdmissionCannotExecuteItsEarlierSnapshot(t *testing.T) {
	for _, receiptOnly := range []bool{false, true} {
		t.Run(map[bool]string{false: "completed", true: "pending-publication"}[receiptOnly], func(t *testing.T) {
			engine := NewEngine()
			defer engine.Close()
			scope := newObject("directory", t.TempDir(), "now", float64(2000))
			call := func(op string, args *Object) any {
				t.Helper()
				value, err := engine.Run(scope.Copy().Merge(args).Merge(newObject("op", op)))
				if err != nil {
					t.Fatal(err)
				}
				return value
			}
			ruleID := "11111111-1111-4111-8111-111111111111"
			call("ruleCreate", newObject("input", newObject("id", ruleID, "name", "Notify", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "notify", "title", "Done", "body", "Hello"), "authority", "execution")))
			event := newObject("id", "cancel-event", "kind", "clara", "occurredAt", float64(1000), "payload", newObject("eventType", "chat.finished"))
			snapshot := obj(obj(call("runBegin", newObject("ruleId", ruleID, "eventId", event.Get("id"), "payload", storedPayload(event, ruleID)))).Get("run"))
			if receiptOnly {
				call("runCancelReceipt", newObject("id", snapshot.Get("id"), "actor", "user-1", "active", false))
			} else if _, err := engine.executor.Cancel(scope, text(snapshot.Get("id")), "user-1"); err != nil {
				t.Fatal(err)
			}
			actions := 0
			result, err := engine.executor.advance(context.Background(), scope, snapshot, event, func(context.Context, string, string, *Object) (any, error) { actions++; return float64(41), nil }, true)
			if err != nil || obj(result).Get("status") != "cancelled" || actions != 0 {
				t.Fatalf("Cancelled action executed: %v %v %d", result, err, actions)
			}
		})
	}
}

func TestCancelledReviewDoesNotResurrectItsEffects(t *testing.T) {
	e := NewEngine()
	defer e.Close()
	scope := newObject("directory", t.TempDir())
	request(t, e, text(scope.Get("directory")), "ruleCreate", "input", newObject("id", testRuleID, "name", "Review", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "notify", "title", "Review", "body", "Pending"), "authority", "confirmation"))
	event := newObject("id", "cancel-review", "kind", "clara", "occurredAt", float64(1000), "payload", newObject("eventType", "chat.finished"))
	result, err := e.executor.Evaluate(context.Background(), scope, event, func(_ context.Context, id, _ string, _ *Object) (any, error) {
		_, err := e.executor.Cancel(scope, strings.TrimSuffix(id, ":review"), "user-1")
		return float64(41), err
	})
	if err != nil || obj(arr(obj(result).Get("runs"))[0]).Get("status") != "cancelled" {
		t.Fatalf("Review cancellation was lost: %v %v", result, err)
	}
	if rows := arr(request(t, e, text(scope.Get("directory")), "filesMetadata", "kind", "effects")); len(rows) != 0 {
		t.Fatalf("Terminal effects were recreated: %v", rows)
	}
}
