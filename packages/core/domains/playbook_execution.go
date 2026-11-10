package domains

import (
	"context"
	"errors"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// One registered invocation replaces the old runner's coroutine and controller.
// The native queue selects roots; every caller shares the same tool-job owner.
type nativePlaybookRun struct {
	id, user, host, runID, stream string
	x                             *executionRuntime
	context                       context.Context
	request                       *j.Object
	cancel                        context.CancelCauseFunc
	done                          chan struct{}
	reply                         *j.Object
}

func (h *Handler) playbookExecution(ctx context.Context, input *j.Object) *j.Object {
	return h.registeredPlaybook(ctx, h.done, input, nil)
}

func (h *Handler) registeredPlaybook(ctx, parent context.Context, input *j.Object, emit func(*j.Object) error) *j.Object {
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if input.Get("command") == "cancel" {
		return h.cancelRegisteredPlaybook(ctx, user, input)
	}
	if input.Get("command") != "run" {
		return j.New("error", "Unknown playbook execution operation")
	}
	id, host := stringValue(input.Get("callId")), stringValue(input.Get("executionHost"))
	runID, stream := stringValue(input.Get("runId")), stringValue(input.Get("streamId"))
	if stream == "" {
		stream = runID
	}
	request := objectValue(input.Get("request"))
	if id == "" || host == "" || request == nil || stringValue(input.Get("runId")) == "" {
		return j.New("error", "A registered playbook invocation is required")
	}
	if err := h.restoreObservations(ctx); err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	x, err := h.chatExecutionOwner(ctx, user, input)
	if err != nil {
		return executionFailure(input, err)
	}
	h.playbookRunMu.Lock()
	if h.playbookRuns == nil {
		h.playbookRuns = map[string]*nativePlaybookRun{}
	}
	run := h.playbookRuns[id]
	if run != nil {
		select {
		case <-run.done:
			if run.reply.Has("next") {
				delete(h.playbookRuns, id)
				run = nil
			}
		default:
		}
	}
	if run != nil && (run.user != user || run.host != host || run.runID != runID || run.stream != stream || !j.DeepEqual(run.request, request)) {
		h.playbookRunMu.Unlock()
		return j.New("error", "Playbook invocation belongs to its original request")
	}
	if run == nil {
		lifetime, cancel := context.WithCancelCause(parent)
		run = &nativePlaybookRun{id: id, x: x, context: lifetime, user: user, host: host, runID: runID, stream: stream, request: objectValue(j.Clone(request)), cancel: cancel, done: make(chan struct{})}
		h.playbookRuns[id] = run
		if h.playbookRunWake != nil {
			close(h.playbookRunWake)
		}
		h.playbookRunWake = make(chan struct{})
		if input.Get("cancelled") == true {
			cause := context.Canceled
			if input.Get("shutdown") == true {
				cause = conversations.ErrJobShutdown
			}
			cancel(cause)
		}
		go func() {
			defer close(run.done)
			defer cancel(nil)
			a := &playbookActions{p: &playbookPump{x: x, user: user}}
			var frame *j.Object
			var failure error
			for {
				frame, failure = a.lookupExecutionFrame(input.Copy().Merge(j.New("domain", "playbook-execution", "user", user, "native", true, "streamId", run.stream)))
				if failure == nil {
					failure = h.restorePlaybookCancellation(run)
				}
				if failure == nil {
					break
				}
				var unavailable *conversations.JobStorageError
				if !errors.As(failure, &unavailable) {
					run.reply = executionFailure(input, failure)
					h.playbookRunMu.Lock()
					if h.playbookRuns[id] == run {
						delete(h.playbookRuns, id)
					}
					h.playbookRunMu.Unlock()
					return
				}
				if executionPause(x.host.ObservationContext(), 250*time.Millisecond, nil) != nil {
					run.reply = executionFailure(input, conversations.ErrJobDetached)
					return
				}
			}
			frame.Set("native", true)
			frame.Set("streamId", run.stream)
			frame.Set("command", "run")
			frame.Set("executionHost", host)
			if failure = x.retainInvocationFrame(x.host.ObservationContext(), user, frame); failure != nil {
				run.reply = executionFailure(frame, failure)
				return
			}
			pump := &playbookPump{x: x, user: user, frame: frame, emit: emit}
			status, failure := pump.runNative(lifetime, objectValue(frame.Get("request")))
			if failure != nil {
				run.reply = executionFailure(frame, failure)
				return
			}
			run.reply = j.New("result", status)
		}()
	}
	h.playbookRunMu.Unlock()
	select {
	case <-run.done:
		return objectValue(j.Clone(run.reply))
	case <-ctx.Done():
		return executionFailure(input, ctx.Err())
	}
}

func (h *Handler) cancelRegisteredPlaybook(ctx context.Context, user string, input *j.Object) *j.Object {
	for {
		h.playbookRunMu.Lock()
		for _, run := range h.playbookRuns {
			if run.host == input.Get("executionHost") && run.stream == input.Get("id") && run.user == user {
				cause := context.Canceled
				if input.Get("shutdown") == true {
					cause = conversations.ErrJobShutdown
				}
				select {
				case <-run.done:
					h.playbookRunMu.Unlock()
					return j.New("result", true)
				default:
				}
				run.cancel(cause)
				h.playbookRunMu.Unlock()
				if err := h.savePlaybookCancellation(run); err != nil {
					return executionFailure(input, err)
				}
				return j.New("result", true)
			}
		}
		if h.playbookRunWake == nil {
			h.playbookRunWake = make(chan struct{})
		}
		wake := h.playbookRunWake
		h.playbookRunMu.Unlock()
		if input.Get("wait") != true {
			return j.New("result", false)
		}
		select {
		case <-wake:
		case <-ctx.Done():
			return fileReply(nil, ctx.Err())
		case <-h.done.Done():
			return fileReply(nil, conversations.ErrJobDetached)
		}
	}
}

func (h *Handler) savePlaybookCancellation(run *nativePlaybookRun) error {
	return run.x.retainInvocationFrame(run.x.host.ObservationContext(), run.user, j.New("domain", "playbook-cancel", "callId", run.id+":cancel", "user", run.user,
		"host", run.host, "streamId", run.stream, "shutdown", errors.Is(context.Cause(run.context), conversations.ErrJobShutdown)))
}

func (h *Handler) restorePlaybookCancellation(run *nativePlaybookRun) error {
	value, err := h.callback(run.x.host.ObservationContext(), "domainObservations", run.user, j.New("lookupCall", run.id+":cancel"))
	if err != nil {
		return conversations.JobStorageUnavailable(err.Error())
	}
	for _, value := range values(objectValue(value).Get("active")) {
		frame := objectValue(value)
		if frame.Get("callId") == run.id+":cancel" {
			if frame.Get("domain") != "playbook-cancel" || frame.Get("user") != run.user || frame.Get("host") != run.host {
				return errors.New("Playbook cancellation belongs to its original invocation")
			}
			cause := context.Canceled
			if frame.Get("shutdown") == true {
				cause = conversations.ErrJobShutdown
			}
			run.cancel(cause)
		}
	}
	// Native nested runs have no separate Node AbortController. Their existing
	// mirrored stream carries an accepted user abort through Core replacement.
	if run.context.Err() == nil {
		stream, _ := h.watchPlaybookStream(run.host, run.stream)
		if stream.Get("aborted") == true {
			run.cancel(context.Canceled)
		}
	}
	return nil
}

func (h *Handler) expirePlaybookInvocation(host, id string) {
	h.playbookRunMu.Lock()
	retired := []*nativePlaybookRun{}
	for key, run := range h.playbookRuns {
		if run.host == host && run.stream == id {
			select {
			case <-run.done:
				delete(h.playbookRuns, key)
				retired = append(retired, run)
			default:
			}
		}
	}
	h.playbookRunMu.Unlock()
	for _, run := range retired {
		_, _ = h.callback(h.done, "domainObservations", run.user, j.New("settled", run.id+":cancel"))
	}
	if h.effect != nil && h.done.Err() == nil {
		value, err := h.callback(h.done, "domainObservations", h.defaultUser, nil)
		if err == nil {
			for _, value := range values(objectValue(value).Get("active")) {
				frame := objectValue(value)
				if frame.Get("domain") == "playbook-application" && frame.Get("executionHost") == host && frame.Get("runId") == id && frame.Get("completed") != nil {
					_ = h.forgetPublicWrite(h.done, stringValue(frame.Get("user")), stringValue(frame.Get("callId")))
				}
			}
		}
	}
}

func (h *Handler) cancelNativePlaybook(host, id, user string, cause error) bool {
	h.playbookRunMu.Lock()
	defer h.playbookRunMu.Unlock()
	found := false
	for _, run := range h.playbookRuns {
		if run.host == host && run.stream == id && (user == "" || run.user == user) {
			select {
			case <-run.done:
			default:
				run.cancel(cause)
				found = true
			}
		}
	}
	return found
}

func (h *Handler) detachPlaybooks(ctx context.Context) error {
	h.playbookRunMu.Lock()
	pending := []*nativePlaybookRun{}
	for _, run := range h.playbookRuns {
		run.cancel(conversations.ErrJobDetached)
		pending = append(pending, run)
	}
	h.playbookRunMu.Unlock()
	var waits sync.WaitGroup
	for _, run := range pending {
		waits.Go(func() {
			select {
			case <-run.done:
			case <-ctx.Done():
			}
		})
	}
	waits.Wait()
	if ctx.Err() != nil {
		return errors.Join(conversations.ErrJobDetached, ctx.Err())
	}
	return nil
}
