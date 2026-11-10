package automations

import (
	"context"

	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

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
			if err := engine.executor.Recover(ctx, scope, call, func(err error) { t.Error(err) }); err != nil {
				t.Fatal(err)
			}
			run := obj(must("runGet", newObject("id", id)))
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
