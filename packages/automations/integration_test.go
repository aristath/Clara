package automations

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeDrainWaitsForAcceptedForegroundExecutionAndStopsNewAdmission(t *testing.T) {
	e := NewEngine()
	defer e.Close()
	scope := newObject("directory", t.TempDir(), "userId", "user-1")
	request(t, e, text(scope.Get("directory")), "ruleCreate", "input", newObject("name", "Notify", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "notify", "title", "Original", "body", "Original"), "authority", "execution"))
	accepted, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	defer func() { once.Do(func() { close(release) }) }()
	e.Integration = func(context.Context, *Object, string, string, *Object) (any, error) {
		close(accepted)
		<-release
		return float64(41), nil
	}
	event := newObject("id", "accepted", "kind", "clara", "occurredAt", float64(1000), "payload", newObject("eventType", "chat.finished"))
	finished := e.Dispatch(j.Encode(scope.Copy().Merge(newObject("op", "executionEvaluate", "event", event))))
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("foreground action was not accepted")
	}
	rows := arr(request(t, e, text(scope.Get("directory")), "runOpen"))
	if len(rows) != 1 {
		t.Fatal("accepted run disappeared")
	}
	id := text(obj(rows[0]).Get("id"))
	for _, equivalent := range []string{id, strings.ToUpper(id), " " + id + " ", " " + strings.ToUpper(id) + " "} {
		if _, err := e.executor.Cancel(scope, equivalent, "user:user-1:web"); err == nil || err.Error() != "automation_run_not_cancellable" {
			t.Fatal("equivalent identity cancelled executing work", equivalent, err)
		}
	}
	stopped := e.Dispatch(j.Encode(newObject("op", "executionRuntimeStop")))
	select {
	case <-stopped:
		t.Fatal("runtime stop abandoned an accepted foreground action")
	case <-time.After(20 * time.Millisecond):
	}
	blocked, err := j.Decode(<-e.Dispatch(j.Encode(scope.Copy().Merge(newObject("op", "executionEvaluate", "event", event.Copy().Merge(newObject("id", "too-late")))))))
	if err != nil || obj(obj(blocked).Get("value")).Get("error") == nil {
		t.Fatal("quiesced runtime admitted another action", err, string(j.Encode(blocked)))
	}
	once.Do(func() { close(release) })
	select {
	case data := <-finished:
		value, err := j.Decode(data)
		if err != nil || obj(obj(value).Get("value")).Get("error") != nil {
			t.Fatal("accepted foreground result was lost", err, string(data))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("accepted foreground action did not finish")
	}
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("runtime did not drain after the original result")
	}
}

func TestNativeApprovalPreservesThePredecessorsReviewAndImmutableActionSnapshot(t *testing.T) {
	e := NewEngine()
	defer e.Close()
	scope := newObject("directory", t.TempDir(), "now", float64(20000))
	rule := obj(request(t, e, text(scope.Get("directory")), "ruleCreate", "input", newObject("name", "Create follow-up", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "todo_create", "title", "Follow up: {{message}}", "description", "From {{event.eventType}}", "tags", []any{"automation"}), "authority", "confirmation"), "now", float64(1000)))
	created := []*Object{}
	notices := 0
	call := func(_ context.Context, _ string, kind string, input *Object) (any, error) {
		if kind == "notify" {
			notices++
			return float64(41), nil
		}
		if kind != "todo_create" {
			t.Fatal("unexpected action", kind)
		}
		created = append(created, input)
		return newObject("id", float64(91)), nil
	}
	value, err := e.executor.Evaluate(t.Context(), scope, newObject("id", "original", "kind", "clara", "occurredAt", float64(1000), "payload", newObject("eventType", "chat.finished", "message", "Chat finished")), call)
	if err != nil {
		t.Fatal(err)
	}
	run := obj(arr(obj(value).Get("runs"))[0])
	preview := newObject("kind", "todo_create", "title", "Follow up: Chat finished", "description", "From chat.finished", "tags", []any{"automation"})
	if run.Get("status") != "pending_confirmation" || !j.DeepEqual(obj(run.Get("result")).Get("preview"), preview) || obj(run.Get("result")).Get("reviewNotificationId") != float64(41) || len(created) != 0 || notices != 1 {
		t.Fatal("review changed or executed before approval", string(j.Encode(run)))
	}
	request(t, e, text(scope.Get("directory")), "ruleUpdate", "id", rule.Get("id"), "expectedRevision", float64(1), "patch", newObject("action", newObject("kind", "todo_create", "title", "Changed later")), "now", float64(21000))
	value, err = e.executor.Approve(t.Context(), scope, text(run.Get("id")), "user:user-1:web", false, call)
	if err != nil || len(created) != 1 {
		t.Fatal("original approval did not execute once", err, len(created))
	}
	input := obj(created[0].Get("input"))
	metadata := obj(input.Get("metadata"))
	approval := obj(obj(obj(value).Get("result")).Get("approval"))
	if input.Get("title") != "Follow up: Chat finished" || input.Get("description") != "From chat.finished" || !j.DeepEqual(input.Get("tags"), []any{"automation"}) || metadata.Get("automationRuleId") != rule.Get("id") || metadata.Get("automationRunId") != run.Get("id") || !j.DeepEqual(created[0].Get("context"), newObject("automationLineage", []any{rule.Get("id")})) || obj(value).Get("status") != "executed" || approval.Get("by") != "user:user-1:web" || approval.Get("at") != float64(20000) || obj(obj(value).Get("result")).Get("todoId") != float64(91) {
		t.Fatal("approval lost its frozen action, provenance or actor", string(j.Encode(value)), string(j.Encode(created)))
	}
	if _, err := e.executor.Approve(t.Context(), scope, text(run.Get("id")), "user:user-1:web", false, call); err == nil || err.Error() != "automation_run_not_approvable" || len(created) != 1 {
		t.Fatal("approval was replayed", err, len(created))
	}
}

// Same before/after-commit expectations as the TS cancellation recovery test.
// Retain the actual prepared frame, replace its owner, then replay the source.
func TestNativeCancellationRetainsItsOriginalFrameAcrossLostPublicationReplies(t *testing.T) {
	for _, published := range []bool{false, true} {
		t.Run(map[bool]string{false: "before-publication", true: "after-publication"}[published], func(t *testing.T) {
			e := NewEngine()
			defer e.Close()
			root := t.TempDir()
			scope := newObject("directory", root, "now", float64(2000))
			rule := obj(request(t, e, root, "ruleCreate", "input", newObject("name", "Cancel", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "notify", "title", "Never", "body", "Cancelled"), "authority", "execution")))
			event := newObject("id", "cancel-replacement", "kind", "clara", "occurredAt", float64(1000), "payload", newObject("eventType", "chat.finished"))
			run := obj(obj(request(t, e, root, "runBegin", "ruleId", rule.Get("id"), "eventId", event.Get("id"), "payload", storedPayload(event, text(rule.Get("id"))), "now", float64(1000))).Get("run"))
			held := make(chan *Object, 1)
			e.Retain = func(_ context.Context, state *Object) error {
				if state != nil && state.Get("published") == published {
					held <- obj(j.Clone(state))
					return errors.New("Lost publication acknowledgement")
				}
				return nil
			}
			finished := make(chan error, 1)
			go func() { _, err := e.executor.Cancel(scope, text(run.Get("id")), "user-1"); finished <- err }()
			var retained *Object
			select {
			case retained = <-held:
			case <-time.After(5 * time.Second):
				t.Fatal("original cancellation frame was not retained")
			}
			e.Detach(nil)
			if err := <-finished; !errors.Is(err, context.Canceled) {
				t.Fatal("owner loss did not preserve its pending publication", err)
			}
			if err := e.Close(); err != nil {
				t.Fatal(err)
			}
			replacement := NewEngine()
			defer replacement.Close()
			replacement.Observe(e.Checkpoint())
			replacement.ObserveRecords(e.KnownRecords())
			scope.Set("established", true)
			scope.Set("retained", []any{retained.Get("prepared")})
			if _, err := replacement.Run(scope.Copy().Merge(newObject("op", "filesRecover"))); err != nil {
				t.Fatal(err)
			}
			actions := 0
			value, err := replacement.executor.Evaluate(t.Context(), scope, event, func(context.Context, string, string, *Object) (any, error) {
				actions++
				return float64(41), nil
			})
			if err != nil || actions != 0 || len(arr(obj(value).Get("runs"))) != 1 {
				t.Fatal("cancellation recovery repeated the original action", err, actions, string(j.Encode(value)))
			}
			recovered := obj(arr(obj(value).Get("runs"))[0])
			if recovered.Get("id") != run.Get("id") || recovered.Get("status") != "cancelled" || recovered.Get("completedAt") != float64(2000) || !j.DeepEqual(obj(recovered.Get("result")).Get("cancellation"), newObject("by", "user-1", "at", float64(2000))) {
				t.Fatal("cancellation identity, time or actor changed", string(j.Encode(recovered)))
			}
		})
	}
}
