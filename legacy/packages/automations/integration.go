package automations

import (
	"context"
	"errors"
	"strings"
)

func callbackEffect(id string) (string, string) {
	id = id[strings.LastIndex(id, "\x00")+1:]
	separator := strings.LastIndex(id, ":")
	if separator < 0 {
		return "", ""
	}
	runID, stage := id[:separator], id[separator+1:]
	switch stage {
	case "answer":
		return runID, "clara-answer"
	case "review":
		return runID, "review-notification"
	case "notify", "todo", "answer-notification":
		return runID, "core-action"
	}
	return "", ""
}

func (e *Engine) Shutdown() { e.Detach(nil) }

// Detachment ends local observers while the retained physical owner continues.
func (e *Engine) Detach(cause error) {
	e.stop(cause)
	e.runtimeMu.Lock()
	if e.runtime != nil {
		e.runtime.Stop()
	}
	e.runtimeMu.Unlock()
}

func (e *Engine) integration(scope *Object) action {
	return func(ctx context.Context, id, kind string, input *Object) (any, error) {
		if e.Integration == nil {
			return nil, unavailable("Automation integrations are unavailable; work remains pending", nil)
		}
		return e.Integration(ctx, scope, id, kind, input)
	}
}

func (e *Engine) executionDispatch(q *Object) <-chan []byte {
	result := make(chan []byte, 1)
	ctx := e.ctx
	op := strings.TrimPrefix(text(q.Get("op")), "execution")
	var runtime *runtime
	var admissionErr error
	foreground := op == "Evaluate" || op == "Approve" || op == "Resume"
	e.runtimeMu.Lock()
	if foreground {
		if e.quiesced {
			admissionErr = unavailable("Automation admission is paused while accepted work drains", nil)
		} else {
			e.executing.Add(1)
		}
	}
	if op == "RuntimeStop" {
		e.quiesced = true
	}
	if op == "Runtime" {
		if e.runtime != nil {
			admissionErr = errors.New("Automation runtime is already running")
		} else {
			e.quiesced = false
			runtime = newRuntime(e, q, ctx)
			e.runtime = runtime
		}
	}
	e.runtimeMu.Unlock()
	go func() {
		if admissionErr != nil {
			result <- e.reply(nil, admissionErr, nil)
			return
		}
		if foreground {
			defer e.executing.Done()
		}
		var value any
		var err error
		switch op {
		case "Return":
			q.Set("established", true)
			err = e.executor.returned(ctx, q)
		case "Cancel":
			value, err = e.executor.Cancel(q, text(q.Get("id")), text(q.Get("actor")))
		case "Evaluate":
			value, err = e.executor.Evaluate(ctx, q, obj(q.Get("event")), e.integration(q))
		case "Approve", "Resume":
			value, err = e.executor.Approve(ctx, q, text(q.Get("id")), text(q.Get("actor")), q.Get("op") == "executionResume", e.integration(q))
		case "Deny":
			value, err = e.executor.query(ctx, q, "runDeny", newObject("id", q.Get("id"), "actor", q.Get("actor"), "now", now(q)), true)
		case "Activity":
			value, err = e.executor.query(ctx, q, "activityEnqueue", newObject("envelope", q.Get("envelope")), true)
		case "Runtime":
			if admissionErr != nil {
				err = admissionErr
			} else {
				runtime.run()
				e.runtimeMu.Lock()
				if e.runtime == runtime {
					e.runtime = nil
				}
				e.runtimeMu.Unlock()
			}
		case "RuntimeStop", "Wake":
			e.runtimeMu.Lock()
			runtime := e.runtime
			if runtime != nil {
				if op == "Wake" {
					runtime.Wake(boolean(q.Get("schedule")))
				} else {
					runtime.Stop()
				}
			}
			e.runtimeMu.Unlock()
			if op == "RuntimeStop" {
				if runtime != nil {
					<-runtime.done
				}
				e.executing.Wait()
			}
		default:
			err = errors.New("Unknown automation execution operation")
		}
		result <- e.reply(value, err, nil)
	}()
	return result
}
