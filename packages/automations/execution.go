package automations

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
)

// action invokes an integration owned by Core. Decisions, receipts and recovery
// remain here; the host receives only the integration's input and stable identity.
type action func(context.Context, string, string, *Object) (any, error)

type dispatchProgress struct{}

type executionResult struct {
	done  chan struct{}
	value any
	err   error
}

type executor struct {
	engine *Engine
	mu     sync.Mutex
	active map[string]*executionResult
}

func storageError(err error) bool {
	var failure *storageFailure
	var record *records.Error
	var path *os.PathError
	var errno syscall.Errno
	var temporary interface{ Temporary() bool }
	if errors.As(err, &temporary) && temporary.Temporary() {
		return true
	}
	return errors.As(err, &failure) || errors.As(err, &record) || errors.As(err, &path) || errors.As(err, &errno)
}

func pause(ctx context.Context) error {
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// Save the prepared envelopes and result together in this call until publication
// succeeds. Retrying a failed publication must not allocate another run or effect.
func (e *executor) query(ctx context.Context, scope *Object, op string, args *Object, write bool) (any, error) {
	q := scope.Copy().Merge(args)
	q.Set("op", op)
	var prepared *Object
	var result any
	reported := false
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		e.engine.mu.Lock()
		var err error
		busy := e.engine.transactionBusy(scope, prepared != nil)
		if busy {
			err = unavailable("Automation transaction is busy; will retry", nil)
		} else if prepared != nil {
			// The prepared frame and original result below own this retry.
		} else if write {
			var admitted any
			admitted, err = e.engine.run(scope.Copy().Merge(newObject("op", "filesBegin")))
			if err == nil && admitted != true {
				err = unavailable("Automation transaction is busy; will retry", nil)
			} else if err == nil {
				result, err = e.engine.run(q)
				if err == nil {
					var value any
					value, err = e.engine.run(scope.Copy().Merge(newObject("op", "filesPrepare")))
					prepared = obj(value)
				}
				if err != nil {
					_, _ = e.engine.run(scope.Copy().Merge(newObject("op", "filesAbort")))
				}
			}
		} else {
			result, err = e.engine.run(q)
		}
		e.engine.mu.Unlock()
		if err != nil && !busy && op == "evaluationPlan" && ctx.Value(dispatchProgress{}) != nil {
			// The durable source still owns this event. Before admission, let
			// its existing failure/backoff path retry an unavailable profile;
			// holding a page of blocked readers would hide later healthy work.
			return nil, err
		}
		if err == nil && prepared != nil {
			err = e.engine.retainPublication(ctx, scope, prepared, result, false)
			if err == nil {
				e.engine.mu.Lock()
				_, err = e.engine.run(scope.Copy().Merge(newObject("op", "filesCommitPrepared", "prepared", prepared)))
				e.engine.mu.Unlock()
			}
			if err == nil {
				err = e.engine.retainPublication(ctx, scope, prepared, result, true)
			}
		} else if err == nil {
			err = e.engine.retain(ctx)
		}
		if err == nil || !storageError(err) {
			return result, err
		}
		if !reported {
			fmt.Fprintln(os.Stderr, "[automations]", op, text(scope.Get("directory")), "deferred; retaining work:", err)
			reported = true
		}
		if release, ok := ctx.Value(dispatchProgress{}).(func()); ok {
			release()
		}
		if err = pause(ctx); err != nil {
			return nil, err
		}
	}
}

func (e *Engine) retain(ctx context.Context) error {
	if e.Retain != nil {
		if err := e.Retain(ctx, nil); err != nil {
			return unavailable("Automation observations remain pending", err)
		}
	}
	return nil
}

// The existing application observation host carries this prepared frame, not
// another journal. Publication and acknowledgement reuse its exact identity.
func (e *Engine) retainPublication(ctx context.Context, scope, prepared *Object, value any, published bool) error {
	if e.Retain != nil {
		if err := e.Retain(ctx, newObject("scope", scope, "prepared", prepared, "value", value, "published", published)); err != nil {
			return unavailable("Automation publication remains retained for recovery", err)
		}
	}
	return nil
}

func now(scope *Object) float64 {
	if safe(scope.Get("now")) {
		return num(scope.Get("now"))
	}
	return float64(time.Now().UnixMilli())
}

func executionKey(scope *Object, id string) string {
	root, _ := filepath.Abs(text(scope.Get("directory")))
	return root + "\x00" + id
}

func (e *executor) once(ctx context.Context, key string, work func() (any, error)) (any, error) {
	e.mu.Lock()
	if active := e.active[key]; active != nil {
		e.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-active.done:
			return active.value, active.err
		}
	}
	active := &executionResult{done: make(chan struct{})}
	e.active[key] = active
	e.mu.Unlock()
	active.value, active.err = work()
	e.mu.Lock()
	delete(e.active, key)
	close(active.done)
	e.mu.Unlock()
	return active.value, active.err
}

func (e *executor) effect(ctx context.Context, scope *Object, runID, kind string, work func() (any, error)) (any, error) {
	return e.once(ctx, executionKey(scope, runID+"\x00"+kind), func() (any, error) {
		value, err := e.query(ctx, scope, "effectBegin", newObject("runId", runID, "kind", kind, "now", float64(time.Now().UnixMilli())), true)
		if err != nil {
			return nil, err
		}
		receipt := obj(value)
		if receipt.Get("returned") == true {
			return receipt.Get("value"), nil
		}
		value, err = work()
		if err != nil {
			return nil, err
		}
		_, err = e.query(ctx, scope, "effectReturn", newObject("runId", runID, "kind", kind, "value", value, "startedAt", receipt.Get("startedAt")), true)
		return value, err
	})
}

// Save returned host results before acknowledging them. Core retains a result
// until this succeeds, including when the owning worker has been replaced.
func (e *executor) returned(ctx context.Context, q *Object) error {
	if text(q.Get("error")) != "" {
		return nil
	}
	id := text(q.Get("id"))
	id = id[strings.LastIndex(id, "\x00")+1:]
	separator := strings.LastIndex(id, ":")
	if separator < 0 {
		return errors.New("automation_callback_identity_invalid")
	}
	runID, stage := id[:separator], id[separator+1:]
	if _, kind := callbackEffect(text(q.Get("id"))); kind != "" {
		run, err := e.query(ctx, q, "runGet", newObject("id", runID), false)
		if err != nil {
			return err
		}
		if obj(run) != nil && obj(run).Get("completedAt") != nil {
			return nil
		}
	}
	value, kind := q.Get("value"), ""
	switch stage {
	case "notify":
		kind, value = "core-action", newObject("notificationId", value)
	case "todo":
		kind, value = "core-action", newObject("todoId", obj(value).Get("id"))
	case "review":
		kind = "review-notification"
	case "answer":
		kind = "clara-answer"
	case "answer-notification":
		answer, err := e.query(ctx, q, "filesRead", newObject("kind", "effects", "id", string(j.Encode([]any{runID, "clara-answer"}))), false)
		if err != nil {
			return err
		}
		if obj(answer).Get("state") != "returned" {
			return unavailable("Automation answer save is pending", nil)
		}
		kind, value = "core-action", newObject("response", cut(trim(text(obj(answer).Get("value"))), 8000), "notificationId", value)
	default:
		return nil
	}
	saved, err := e.query(ctx, q, "filesRead", newObject("kind", "effects", "id", string(j.Encode([]any{runID, kind}))), false)
	if err != nil {
		return err
	}
	if obj(saved) == nil {
		return errors.New("automation_callback_intent_missing")
	}
	_, err = e.query(ctx, q, "effectReturn", newObject("runId", runID, "kind", kind, "value", value, "startedAt", obj(saved).Get("startedAt")), true)
	return err
}

func (e *executor) complete(ctx context.Context, scope, run *Object, status string, result any, cause any) (any, error) {
	value, err := e.query(ctx, scope, "runComplete", newObject("id", run.Get("id"), "status", status, "result", result, "error", cause, "now", now(scope)), true)
	if err == nil && e.engine.Reconcile != nil {
		err = e.engine.Reconcile(ctx, scope, obj(value))
	}
	return value, err
}

func (e *executor) action(ctx context.Context, scope, run, event *Object, call action) (any, error) {
	plan, err := actionPlan(run, event)
	if err != nil {
		return nil, err
	}
	id := text(run.Get("id"))
	input := obj(plan.Get("input"))
	switch plan.Get("kind") {
	case "notify":
		value, err := call(ctx, id+":notify", "notify", input)
		return newObject("notificationId", value), err
	case "todo_create":
		value, err := call(ctx, id+":todo", "todo_create", newObject("input", input, "context", plan.Get("context")))
		return newObject("todoId", obj(value).Get("id")), err
	case "ask_clara":
		value, err := e.effect(ctx, scope, id, "clara-answer", func() (any, error) { return call(ctx, id+":answer", "ask_clara", input) })
		if err != nil {
			return nil, err
		}
		response := cut(trim(text(value)), 8000)
		if response == "" {
			return nil, errors.New("automation_clara_response_empty")
		}
		notice, err := call(ctx, id+":answer-notification", "notify", newObject("dedupeKey", "automation-answer:"+id, "title", run.Get("ruleName"), "body", response))
		return newObject("response", response, "notificationId", notice), err
	}
	return nil, errors.New("automation_action_not_core_executable")
}

func (e *executor) fail(ctx context.Context, scope, run *Object, cause error, call action) (any, error) {
	message := cut(trim(cause.Error()), 1000)
	if message == "" {
		message = "Unknown automation failure"
	}
	failed, err := e.complete(ctx, scope, run, "failed", nil, message)
	if err != nil {
		if err.Error() == "automation_run_already_completed" {
			return e.query(ctx, scope, "runGet", newObject("id", run.Get("id")), false)
		}
		return nil, err
	}
	_, _ = call(ctx, text(run.Get("id"))+":failure", "notify", newObject("dedupeKey", "automation-failed:"+text(run.Get("id")), "title", "Automation failed", "body", cut(text(run.Get("ruleName"))+": "+message, 8000)))
	return failed, nil
}

func (e *executor) advance(ctx context.Context, scope, run, event *Object, call action, execute bool) (any, error) {
	plan := newObject("kind", "execute")
	if !execute {
		var err error
		plan, err = advancePlan(run, event)
		if err != nil {
			return e.fail(ctx, scope, run, err, call)
		}
		if plan.Get("kind") == "execute" {
			return e.advance(ctx, scope, run, event, call, true)
		}
	}
	work := func() (any, error) {
		var value any
		var err error
		if execute {
			value, err = e.query(ctx, scope, "runGet", newObject("id", run.Get("id")), false)
			if err != nil {
				return nil, err
			}
			run = obj(value)
			if run == nil {
				return nil, errors.New("automation_run_not_found")
			}
			if run.Get("completedAt") != nil {
				return run, nil
			}
			if run.Get("status") != "pending_execution" {
				return nil, errors.New("automation_run_not_executable")
			}
			cancellation, err := e.query(ctx, scope, "filesRead", newObject("kind", "effects", "id", string(j.Encode([]any{run.Get("id"), "cancellation"}))), false)
			if err != nil {
				return nil, err
			}
			if receipt := obj(cancellation); receipt != nil {
				return e.query(ctx, scope, "runComplete", newObject("id", run.Get("id"), "status", "cancelled", "result", newObject("cancellation", newObject("by", receipt.Get("actor"), "at", receipt.Get("at"))), "now", receipt.Get("at")), true)
			}
		}
		id := text(run.Get("id"))
		switch plan.Get("kind") {
		case "review":
			value, err = e.effect(ctx, scope, id, "review-notification", func() (any, error) { return call(ctx, id+":review", "notify", obj(plan.Get("notification"))) })
			if err == nil {
				value, err = e.query(ctx, scope, "runAnnotate", newObject("id", id, "result", newObject("preview", plan.Get("preview"), "reviewNotificationId", value)), true)
			}
		default:
			value, err = e.effect(ctx, scope, id, "core-action", func() (any, error) { return e.action(ctx, scope, run, event, call) })
			if err == nil {
				status := "executed"
				if plan.Get("kind") == "recommend" {
					status = "recommended"
				}
				value, err = e.complete(ctx, scope, run, status, value, nil)
			}
		}
		if err != nil {
			if storageError(err) || ctx.Err() != nil {
				return nil, err
			}
			return e.fail(ctx, scope, run, err, call)
		}
		return value, nil
	}
	if execute {
		return e.once(ctx, executionKey(scope, text(run.Get("id"))), work)
	}
	return work()
}

// Evaluate preserves rule order and returns the same matched IDs and run records
// as an explicit evaluation through Core.
func (e *executor) Evaluate(ctx context.Context, scope, input *Object, call action) (any, error) {
	value, err := e.query(ctx, scope, "evaluationPlan", newObject("event", input), false)
	if err != nil {
		return nil, err
	}
	plan := obj(value)
	event := obj(plan.Get("event"))
	matched, runs := []any{}, []any{}
	for _, value := range arr(plan.Get("rules")) {
		rule := obj(value)
		matched = append(matched, rule.Get("id"))
		begun, err := e.query(ctx, scope, "runBegin", newObject("ruleId", rule.Get("id"), "eventId", event.Get("id"), "payload", storedPayload(event, text(rule.Get("id"))), "now", now(scope)), true)
		if err != nil {
			return nil, err
		}
		if begun == nil {
			continue
		}
		run := obj(obj(begun).Get("run"))
		if obj(begun).Get("duplicate") == true || run.Get("completedAt") != nil {
			runs = append(runs, run)
			continue
		}
		runEvent := event.Copy()
		runEvent.Set("lineageRuleIds", append(append([]any{}, arr(event.Get("lineageRuleIds"))...), rule.Get("id")))
		value, err := e.advance(ctx, scope, run, runEvent, call, false)
		if err != nil {
			return nil, err
		}
		runs = append(runs, value)
	}
	return newObject("eventId", event.Get("id"), "matchedRuleIds", matched, "runs", runs), nil
}

func (e *executor) Approve(ctx context.Context, scope *Object, id, actor string, resume bool, call action) (any, error) {
	value, err := e.query(ctx, scope, "runGet", newObject("id", id), false)
	if err != nil {
		return nil, err
	}
	run := obj(value)
	if run == nil {
		return nil, errors.New("automation_run_not_found")
	}
	if !resume || run.Get("status") == "prepared" || run.Get("status") == "pending_confirmation" {
		value, err = e.query(ctx, scope, "runApprove", newObject("id", id, "actor", actor, "now", now(scope)), true)
		if err != nil {
			return nil, err
		}
		run = obj(value)
	} else {
		if obj(obj(run.Get("result")).Get("approval")).Get("by") != actor {
			return nil, errors.New("automation_run_not_approvable")
		}
		if run.Get("completedAt") != nil {
			return run, nil
		}
	}
	return e.advance(ctx, scope, run, eventFromRun(run), call, true)
}

func (e *executor) Cancel(scope *Object, id, actor string) (any, error) {
	return e.query(e.engine.ctx, scope, "runCancel", newObject("id", id, "actor", actor, "now", now(scope)), true)
}

func (e *executor) Recover(ctx context.Context, scope *Object, call action, report func(error)) error {
	rows, err := e.engine.readCommitted(scope.Copy().Merge(newObject("op", "filesMetadata", "kind", "effects")))
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	var pending sync.WaitGroup
	for _, value := range arr(rows) {
		id := text(obj(value).Get("runId"))
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		pending.Add(1)
		go func() {
			defer pending.Done()
			value, err := e.engine.readCommitted(scope.Copy().Merge(newObject("op", "runGet", "id", id)))
			run := obj(value)
			if err == nil && run != nil {
				if e.engine.Reconcile != nil {
					if err = e.engine.Reconcile(ctx, scope, run); err != nil {
						if !storageError(err) && ctx.Err() == nil {
							_, err = e.fail(ctx, scope, run, err, call)
						}
						if err != nil {
							report(err)
						}
						return
					}
				}
				if run.Get("completedAt") != nil {
					return
				}
				var cancellation any
				cancellation, err = e.engine.readCommitted(scope.Copy().Merge(newObject("op", "filesRead", "kind", "effects", "id", string(j.Encode([]any{id, "cancellation"})))))
				if err == nil {
					if obj(cancellation) != nil {
						_, err = e.Cancel(scope, id, text(obj(cancellation).Get("actor")))
					} else if run.Get("status") == "pending_execution" {
						if _, ok := obj(run.Get("result")).Get("commandId").(string); !ok {
							_, err = e.advance(ctx, scope, run, eventFromRun(run), call, true)
						}
					} else if run.Get("status") == "recommended" || ((run.Get("status") == "prepared" || run.Get("status") == "pending_confirmation") && obj(run.Get("result")).Get("reviewNotificationId") == nil) {
						_, err = e.advance(ctx, scope, run, eventFromRun(run), call, false)
					}
				}
			}
			if err != nil {
				report(err)
			}
		}()
	}
	pending.Wait()
	return nil
}
