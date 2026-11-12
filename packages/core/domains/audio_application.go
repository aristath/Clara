package domains

import (
	"context"
	"errors"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// HTTP and remaining display callers use the existing pending-write and physical
// invocation receipts. Core can be replaced between admission and acknowledgement
// without creating another queue or repeating an audio action.
func (h *Handler) audioApplication(ctx context.Context, input *j.Object) *j.Object {
	user, id := stringValue(input.Get("user")), stringValue(input.Get("callId"))
	// A caller may lose any continuation or the terminal reply. Its original
	// effect is not evidence that the accepted invocation has not already run.
	if input.Get("outcome") == nil && h.effect != nil {
		observed, err := h.callback(ctx, "domainObservations", user, j.New("lookupCall", id))
		if err != nil {
			return j.New("next", input.Copy(), "delay", 100, "error", err.Error())
		}
		for _, value := range values(objectValue(observed).Get("active")) {
			saved := objectValue(value)
			if saved.Get("callId") == id {
				if saved.Get("domain") != "audio-application" || saved.Get("user") != user {
					return j.New("error", "Audio continuation belongs to its original invocation")
				}
				input = saved
				break
			}
		}
	}
	next := input.Copy()
	wait := func(err error) *j.Object {
		reply := j.New("next", next, "delay", 100)
		if err != nil {
			reply.Set("error", err.Error())
		}
		return reply
	}
	if input.Get("effect") == nil {
		op := stringValue(input.Get("op"))
		if op != "speech-prepare" && op != "display-speech" && op != "audio-playback" {
			return j.New("error", "Unknown native audio command")
		}
		effect := j.New("kind", op)
		for _, field := range []string{"input", "speech", "controls", "request"} {
			if input.Has(field) {
				effect.Set(field, input.Get(field))
			}
		}
		if err := h.configureAudioEffect(user, effect); err != nil {
			return wait(err)
		}
		next.Set("effect", effect)
		if err := h.rememberPublicWrite(ctx, user, next); err != nil {
			return wait(err)
		}
		return wait(nil)
	}
	if input.Get("host") == nil {
		value, err := h.callback(ctx, "jobProvider", user, j.New("command", "list"))
		if err != nil {
			return wait(err)
		}
		host := objectValue(value).Get("host")
		if host == nil {
			return wait(errors.New("Audio execution owner is unavailable"))
		}
		next.Set("host", host)
		if err := h.rememberPublicWrite(ctx, user, next); err != nil {
			return wait(err)
		}
		return wait(nil)
	}
	outcome := objectValue(input.Get("outcome"))
	if outcome == nil {
		command := "start"
		if input.Get("observed") == true {
			command = "status"
			if input.Get("cancelled") == true {
				command = "cancel"
			}
		}
		value, err := h.callback(ctx, "jobProvider", user, j.New("command", command, "host", input.Get("host"), "id", id,
			"cancelled", input.Get("cancelled"), "input", j.New("operation", "tool-effect", "effect", input.Get("effect"), "job", j.New("id", id, "owner", j.New("userId", user)))))
		if err != nil {
			return wait(err)
		}
		outcome = objectValue(value)
		if outcome.Get("host") != input.Get("host") || outcome.Get("status") == "replaced" || command != "start" && outcome.Get("status") == "missing" {
			return j.New("error", "The original audio execution owner is unavailable; inspect the accepted action before repeating it", "outcomeUnknown", true)
		}
		if outcome.Get("status") != "done" {
			next.Set("observed", true)
			if err := h.rememberPublicWrite(ctx, user, next); err != nil {
				return wait(err)
			}
			return wait(nil)
		}
		next.Set("outcome", outcome)
		if err := h.rememberPublicWrite(ctx, user, next); err != nil {
			return wait(err)
		}
	}
	value, err := h.callback(ctx, "jobProvider", user, j.New("command", "ack", "host", input.Get("host"), "id", id, "receipt", outcome.Get("receipt")))
	if err != nil {
		return wait(err)
	}
	// Once Core retained the outcome, a replaced physical host cannot clean up
	// its old receipt. Return the saved result without repeating the action.
	if status := objectValue(value).Get("status"); status != "missing" && status != "replaced" {
		return wait(errors.New("Audio outcome cleanup is pending"))
	}
	if problem := objectValue(outcome.Get("failure")); problem != nil {
		return problem.Without("message").Merge(j.New("error", problem.Get("message")))
	}
	return j.New("result", outcome.Get("value"))
}

func (h *Handler) runAudioApplication(ctx context.Context, user string, effect *j.Object) (any, error) {
	if err := h.configureAudioEffect(user, effect); err != nil {
		return nil, err
	}
	id := "audio:" + h.root + ":" + user + ":" + uuid()
	frame := j.New("domain", "audio-application", "user", user, "callId", id, "effect", effect)
	return h.runRetainedAudioRequest(ctx, user, frame)
}

func (h *Handler) runRetainedAudioRequest(ctx context.Context, user string, frame *j.Object) (any, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	id := stringValue(frame.Get("callId"))
	if err := h.rememberPublicWrite(ctx, user, frame); err != nil {
		return nil, err
	}
	h.pendingMu.Lock()
	call := h.retainWriteLocked(id, stringValue(frame.Get("consumer")), frame)
	h.pendingMu.Unlock()
	for {
		reply := h.advanceWrite(id, call, nil)
		if reply.Get("next") == nil {
			if err := h.rememberObservations(h.done); err != nil {
				return nil, err
			}
			if err := h.forgetPublicWrite(h.done, user, id); err != nil {
				return nil, err
			}
			if reply.Has("error") {
				status := int(contextNumber(reply.Get("status")))
				if status == 0 {
					status = 500
				}
				return nil, failure{status, stringValue(reply.Get("error"))}
			}
			return reply.Get("result"), nil
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			call.Lock()
			if call.input != nil {
				call.input.Set("cancelled", true)
				_ = h.rememberPublicWrite(h.done, user, call.input)
				if call.input.Get("domain") == "audio-application" && call.input.Get("host") != nil && call.input.Get("outcome") == nil {
					// Notify the existing handle before returning. In particular,
					// a queued response must not reach playback while its orphan
					// continuation is waiting for the next recovery tick.
					_, _ = h.callback(h.done, "jobProvider", user, j.New("command", "cancel", "host", call.input.Get("host"), "id", id))
				}
			}
			call.Unlock()
			h.pendingMu.Lock()
			call.orphan = true
			h.pendingMu.Unlock()
			go h.finishOrphan(id, call)
			return nil, context.Cause(ctx)
		case <-timer.C:
		}
	}
}
