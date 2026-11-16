package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) ConfigureExecution(profiles func(context.Context) ([]any, error)) {
	h.executionProfiles = profiles
}

func (h *Handler) executionOwner(ctx context.Context, input *j.Object) (*executionRuntime, error) {
	if _, err := h.sourceRoot(objectValue(input.Get("source"))); err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	h.conversations.Observe(objectValue(input.Get("checkpoint")))
	node := stringValue(input.Get("executionHost"))
	if node == "" {
		return nil, errors.New("Execution provider identity is unavailable")
	}
	for {
		h.executionMu.Lock()
		previous := h.execution
		if previous != nil && previous.node != node {
			h.executionMu.Unlock()
			// Go still owns its native model requests. Let their original
			// outcomes reach the existing receipt before replacing observers.
			for !previous.nativeModels.TryLock() {
				if err := executionPause(ctx, 25*time.Millisecond, nil); err != nil {
					return nil, context.Cause(ctx)
				}
			}
			// Verify after draining: the listener may change while Go finishes
			// useful inference. A dead application cannot reclaim its lifetime.
			value, err := h.callback(ctx, "jobProvider", h.defaultUser, j.New("command", "list", "host", node))
			if err != nil {
				previous.nativeModels.Unlock()
				return nil, conversations.JobStorageUnavailable(err.Error())
			}
			if objectValue(value).Get("host") != node || objectValue(value).Get("status") == "replaced" {
				previous.nativeModels.Unlock()
				return nil, errors.New("Execution provider lifetime changed; reconnect to the current application")
			}
			if ctx.Err() != nil {
				previous.nativeModels.Unlock()
				return nil, context.Cause(ctx)
			}
			err = previous.host.Detach(ctx)
			previous.nativeModels.Unlock()
			if err != nil {
				return nil, conversations.JobStorageUnavailable(err.Error())
			}
			h.executionMu.Lock()
			if h.execution != previous {
				h.executionMu.Unlock()
				continue
			}
		} else if previous != nil && (!previous.stopped.Load() || input.Get("command") != "start") {
			h.executionMu.Unlock()
			return previous, nil
		}
		if h.done.Err() != nil {
			h.executionMu.Unlock()
			return nil, conversations.ErrJobDetached
		}
		h.conversations.BindHost(node)
		x := &executionRuntime{handler: h, node: node}
		facts := executionFacts().Merge(j.New("initializing", true))
		x.host = conversations.NewJobHost(&h.conversations, x.effects(), facts, 8)
		h.execution = x
		h.executionMu.Unlock()
		return x, nil
	}
}

func (h *Handler) retainExecution(ctx context.Context, checkpoint *j.Object) error {
	h.mirrorMu.Lock()
	defer h.mirrorMu.Unlock()
	version, _ := j.Number(checkpoint.Get("version")).(float64)
	if uint64(version) <= h.executionMirrored {
		return nil
	}
	state := j.New("conversation", checkpoint)
	h.sourceMu.Lock()
	source := h.source
	h.sourceMu.Unlock()
	if source != nil {
		state.Set("source", wireObject(source))
	}
	if _, err := h.callback(ctx, "domainObservations", h.defaultUser, state); err != nil {
		return err
	}
	h.executionMirrored = uint64(version)
	return nil
}

func (x *executionRuntime) startSupervisor() {
	x.started.Do(func() {
		h := x.handler
		go x.host.Run(x.host.ObservationContext(), filepath.Join(h.root, "users"), func(ready context.Context) ([]any, error) {
			if err := h.restoreObservations(ready); err != nil {
				return nil, err
			}
			users, err := h.executionProfiles(ready)
			if err == nil {
				err = x.reconcileProviders(ready, users)
			}
			return users, err
		})
	})
}

func (x *executionRuntime) profile(user string) (*conversations.JobExecutor, error) {
	return x.host.Profile(user, filepath.Join(x.handler.root, "users", user, "actions"))
}

func (x *executionRuntime) jobCall(user, method string, args ...any) (any, error) {
	return x.handler.jobCall(user, method, args...)
}

func (h *Handler) jobCall(user, method string, args ...any) (any, error) {
	value := h.conversations.JobCall(j.New("root", filepath.Join(h.root, "users", user, "actions"),
		"method", method, "args", args, "now", float64(time.Now().UnixMilli())))
	if value.Has("error") {
		if value.Get("storage") == true {
			return nil, conversations.JobStorageUnavailable(stringValue(value.Get("error")))
		}
		return nil, errors.New(stringValue(value.Get("error")))
	}
	return value.Get("value"), nil
}

func jobUser(job *j.Object) string { return stringValue(objectValue(job.Get("owner")).Get("userId")) }

func (x *executionRuntime) effects() conversations.JobEffects {
	return conversations.JobEffects{
		Execute: func(ctx context.Context, job *j.Object) (any, error) {
			switch job.Get("name") {
			case "image_render":
				return x.renderImage(ctx, job)
			case "video_render":
				return x.renderVideo(ctx, job)
			default:
				return x.invokeTool(ctx, job)
			}
		},
		Adopt: func(ctx context.Context, job *j.Object) (bool, error) {
			continuation, err := x.toolContinuation(ctx, job)
			if err != nil || continuation != nil {
				return continuation != nil, err
			}
			reply, err := x.providerRequest(ctx, jobUser(job), j.New("command", "list"))
			if err != nil {
				return false, err
			}
			calls, _ := reply.Get("calls").([]any)
			for _, value := range calls {
				call := objectValue(value)
				if strings.HasPrefix(stringValue(call.Get("id")), x.providerID(job, "")) && objectValue(objectValue(call.Get("input")).Get("job")).Get("id") == job.Get("id") {
					return true, nil
				}
			}
			return false, nil
		},
		Retain: x.handler.retainExecution,
		Publish: func(ctx context.Context, job *j.Object) error {
			if err := x.publishPendingResults(ctx, job); err != nil {
				return err
			}
			if !executionTerminal(job) || backgroundToolRecipient(job) {
				return nil
			}
			next, err := x.toolContinuation(ctx, job)
			if err != nil || next.Get("publicationJobId") != nil {
				// Raw callers acknowledge their own retained publication.
				return err
			}
			return x.acknowledgeCallerDelivery(job)
		},
		Acknowledge: func(ctx context.Context, job *j.Object) error {
			callerPublication := false
			if job.Get("name") != "image_render" && job.Get("name") != "video_render" {
				if next, err := x.toolContinuation(ctx, job); err != nil {
					return err
				} else {
					callerPublication = next.Get("publicationJobId") != nil
				}
				if callerPublication && rawWorkflowResultMode(stringValue(job.Get("name")), nil) == "" {
					// The raw callback's caller acknowledges its own canonical
					// publication. Job settlement already releases its resources.
					return nil
				}
			}
			current, err := x.jobCall(jobUser(job), "get", job.Get("id"))
			if err != nil {
				return err
			}
			if row := objectValue(current); row != nil {
				job = row
				if executionTerminal(row) {
					if err := x.publishPendingResults(ctx, row); err != nil {
						return err
					}
				}
			}
			if callerPublication {
				return nil
			}
			if ready, err := x.acknowledgeTool(ctx, job); err != nil || !ready {
				return err
			}
			return x.acknowledgeProviders(ctx, job)
		},
		AcknowledgeDelivery: x.handler.acknowledgeToolDelivery,
		Poll: func(ctx context.Context, job *j.Object) (*j.Object, error) {
			if job.Get("name") == "image_render" {
				return x.pollImage(ctx, job)
			}
			video := false
			for _, value := range values(job.Get("external")) {
				video = video || objectValue(value).Get("kind") == "video"
			}
			if !video && workflowHandle(job) {
				return x.pollWorkflow(ctx, job)
			}
			if !video {
				return x.pollExternal(ctx, job)
			}
			return x.pollVideo(ctx, job)
		},
		Cancel: func(ctx context.Context, job *j.Object) error {
			if job.Get("name") == "image_render" {
				return x.cancelImages(ctx, job)
			}
			if workflowHandle(job) {
				if err := x.cancelWorkflow(ctx, job); err != nil {
					return err
				}
				physical := []any{}
				for _, value := range values(job.Get("external")) {
					if objectValue(value).Get("kind") != "workflow" {
						physical = append(physical, value)
					}
				}
				if len(physical) == 0 {
					return nil
				}
				job = job.Copy().Merge(j.New("external", physical))
			}
			videos := []any{}
			for _, value := range values(job.Get("external")) {
				external := objectValue(value)
				if external.Get("kind") == "sentinel_run" {
					if _, err := x.invokePreparedTool(ctx, externalToolJob(job, external, "cancel"), true); err != nil {
						return err
					}
				} else if external.Get("kind") == "video" {
					videos = append(videos, value)
				}
			}
			if len(videos) == 0 {
				return nil
			}
			job = job.Copy().Merge(j.New("external", videos))
			return x.cancelVideos(ctx, job)
		},
		Deliver:  x.deliverToolJob,
		Continue: x.handler.dispatchToolFailures,
	}
}

// Existing callers use this private data API. No owner lock is held while
// waiting for a job or retaining a response on the surviving listener.
func (h *Handler) executionCall(ctx context.Context, input *j.Object) (reply *j.Object) {
	defer func() {
		h.sourceMu.Lock()
		source := h.source
		h.sourceMu.Unlock()
		if source != nil {
			reply.Set("source", wireObject(source))
		}
		reply.Set("conversation", h.conversations.Checkpoint())
	}()
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if input.Get("command") == "result" {
		return j.New("result", input.Get("value"))
	}
	observed, err := h.callback(ctx, "domainObservations", user, nil)
	if err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	stopRequested := false
	for _, value := range values(objectValue(observed).Get("active")) {
		cached := objectValue(value)
		if cached.Get("domain") != "execution-host" {
			continue
		}
		if cached.Get("command") == "stop" && cached.Get("executionHost") == input.Get("executionHost") {
			stopRequested = true
		}
		if cached.Get("callId") == input.Get("callId") && cached.Get("command") == "result" && cached.Get("user") == user {
			return j.New("result", cached.Get("value"), "next", cached)
		}
	}
	if err := h.restoreObservations(ctx); err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	x, err := h.executionOwner(ctx, input)
	if err != nil {
		return executionFailure(input, err)
	}
	if err := h.bindLiveExecution(ctx, x); err != nil {
		return executionFailure(input, err)
	}
	if stopRequested {
		x.host.StopAdmission()
	}
	observing := x.host.ObservationContext()
	if input.Get("command") == "invoke" || input.Get("command") == "ack-invoke" || input.Get("command") == "cancel-invoke" {
		return x.directInvocation(user, input)
	}
	profile, err := x.profile(user)
	if err != nil {
		return executionFailure(input, err)
	}
	selected := objectValue(input.Get("toolContext"))
	if selected != nil && (input.Get("command") == "enqueue" || input.Get("command") == "dispatch") {
		request := objectValue(input.Get("input"))
		if jobUser(request) != user {
			return executionFailure(input, errors.New("Tool job owner does not match the execution context"))
		}
		if err := x.registerToolContext(ctx, request, selected); err != nil {
			return executionFailure(input, err)
		}
	}
	var value any
	switch input.Get("command") {
	case "enqueue":
		value, err = enqueueToolJob(profile, objectValue(input.Get("input")))
	case "dispatch":
		value, err = profile.Dispatch(observing, objectValue(input.Get("input")))
	case "wait":
		wait := ctx
		var cancel context.CancelFunc
		if duration, ok := j.Number(input.Get("timeoutMs")).(float64); ok && duration > 0 {
			wait, cancel = context.WithTimeout(wait, time.Duration(duration*float64(time.Millisecond)))
			defer cancel()
		}
		value, err = profile.Wait(wait, stringValue(input.Get("id")))
	case "cancel":
		value, err = profile.Cancel(observing, stringValue(input.Get("id")))
	case "cancel-input":
		job, problem := profile.Enqueue(objectValue(input.Get("input")).Copy().Merge(j.New("cancelRequested", true)))
		if problem != nil {
			err = problem
		} else {
			value, err = profile.Cancel(observing, stringValue(job.Get("id")))
		}
	case "start", "supervise":
		if h.executionProfiles == nil {
			err = errors.New("Native profile discovery is unavailable")
		} else {
			if !stopRequested && !x.stopped.Load() {
				x.startSupervisor()
			}
			value = true
			if input.Get("command") == "supervise" {
				err = x.host.Wait(ctx)
			}
		}
	case "stop":
		x.host.StopAdmission()
		if !x.stopped.Load() {
			if h.executionProfiles == nil {
				err = conversations.JobStorageUnavailable("Native profile discovery is unavailable")
			} else {
				var users []any
				users, err = h.executionProfiles(ctx)
				if err == nil {
					err = x.reconcileProviders(ctx, users)
				}
				if err == nil {
					err = x.host.Discover(filepath.Join(h.root, "users"), users)
				}
			}
			if err != nil {
				return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
			}
			err = x.host.Stop(ctx)
			if err == nil {
				x.stopped.Store(true)
			}
		}
		if err == nil {
			err = x.finishSupervisors(ctx)
		}
		if err == nil {
			// Recovery and final delivery can change observations without running
			// another callback. Retain them before the provider listener closes.
			if mirrorErr := h.retainExecution(ctx, h.conversations.Checkpoint()); mirrorErr != nil {
				err = conversations.JobStorageUnavailable(mirrorErr.Error())
			}
		}
		value = err == nil
	default:
		err = errors.New("Unknown native execution operation")
	}
	if err != nil {
		var unavailable *conversations.JobStorageError
		if selected != nil && !errors.As(err, &unavailable) && !errors.Is(err, conversations.ErrJobDetached) {
			if _, cleanup := x.acknowledgeTool(observing, objectValue(input.Get("input"))); cleanup != nil {
				return executionFailure(input, cleanup)
			}
		}
		return executionFailure(input, err)
	}
	if selected != nil && executionTerminal(objectValue(value)) {
		if _, err := x.acknowledgeTool(observing, objectValue(value)); err != nil {
			return executionFailure(input, err)
		}
	}
	if id := stringValue(input.Get("callId")); id != "" && input.Get("command") != "start" && input.Get("command") != "supervise" && input.Get("command") != "stop" {
		next := j.New("domain", "execution-host", "command", "result", "user", user, "callId", id, "value", value)
		if _, err := h.callback(observing, "domainObservations", user, j.New("pending", next)); err != nil {
			return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
		}
		return j.New("result", value, "next", next)
	}
	return j.New("result", value)
}

func enqueueToolJob(profile *conversations.JobExecutor, input *j.Object) (*j.Object, error) {
	job, err := profile.Enqueue(input)
	if err == nil {
		go func() {
			if err := profile.Tick(); err != nil {
				log.Printf("Tool queue dispatch will retry: %v", err)
			}
		}()
	}
	return job, err
}

func executionFailure(input *j.Object, err error) *j.Object {
	var unavailable *conversations.JobStorageError
	if errors.Is(err, conversations.ErrJobDetached) || errors.As(err, &unavailable) {
		return j.New("error", err.Error(), "retryable", true, "next", input.Copy(), "delay", 250)
	}
	return j.New("error", err.Error())
}

func executionTerminal(job *j.Object) bool {
	switch job.Get("status") {
	case "succeeded", "failed", "unknown", "cancelled":
		return true
	}
	return false
}

// Retain replies in the existing caller observation, before releasing the
// canonical result to background retirement. Transport retries return that exact
// Go-authored continuation instead of admitting another action.
func (x *executionRuntime) publishPendingResults(ctx context.Context, job *j.Object) error {
	user := jobUser(job)
	value, err := x.handler.callback(ctx, "domainObservations", user, nil)
	if err != nil {
		return err
	}
	active, _ := objectValue(value).Get("active").([]any)
	owner := objectValue(job.Get("owner"))
	for _, value := range active {
		request := objectValue(value)
		origin := objectValue(request.Get("toolInvocation"))
		if executionTerminal(job) && request.Get("publicationJobId") == job.Get("id") && request.Get("callId") == jobInvocation(job) &&
			origin.Get("user") == user && origin.Get("name") == job.Get("name") && request.Get("stage") != "workflow-result" {
			if mode := rawWorkflowResultMode(stringValue(job.Get("name")), objectValue(request.Get("completed"))); mode != "" {
				result := rawWorkflowResult(mode, objectValue(job.Get("result")))
				next := request.Copy().Merge(j.New("stage", "workflow-result", "completed", result.Copy()))
				publication := x.registryContext(ctx)
				reply := x.handler.retainToolReply(publication, request, result.Copy().Merge(j.New("next", next)))
				if reply.Get("receiptPending") == true {
					return conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
				}
			}
		}
		if request.Get("domain") != "execution-host" || request.Get("user") != user || request.Get("command") == "result" {
			continue
		}
		matched := false
		switch request.Get("command") {
		case "dispatch", "enqueue", "cancel-input":
			input := objectValue(request.Get("input"))
			requestOwner := objectValue(input.Get("owner"))
			matched = input.Get("callId") == job.Get("callId") && input.Get("name") == job.Get("name") && requestOwner.Get("runId") == owner.Get("runId") && requestOwner.Get("userId") == user
		case "wait", "cancel":
			matched = request.Get("id") == job.Get("id")
		}
		if !matched || stringValue(request.Get("callId")) == "" {
			continue
		}
		next := j.New("domain", "execution-host", "command", "result", "user", user, "callId", request.Get("callId"), "value", job)
		if _, err := x.handler.callback(ctx, "domainObservations", user, j.New("pending", next)); err != nil {
			return err
		}
	}
	return nil
}

func (h *Handler) DetachExecution(ctx context.Context) error {
	h.detachAutomations()
	h.stopCalendarSync()
	// The queue may be settling a canonical claim. Detach its dispatcher before
	// ending the observation lifetime needed to acknowledge that publication.
	queueError := h.detachPlaybookQueue(ctx)
	h.executionMu.Lock()
	x := h.execution
	h.executionMu.Unlock()
	if x != nil {
		// A caller can observe canonical completion just before its worker
		// retires the physical receipts. Reconcile those confirmed outcomes
		// while the observation lifetime is still available; active work stays
		// retained for the replacement as before.
		var retirement error
		if !x.stopped.Load() && x.host.ObservationContext().Err() == nil && h.executionProfiles != nil {
			var users []any
			users, retirement = h.executionProfiles(ctx)
			if retirement == nil {
				retirement = x.reconcileProviders(ctx, users)
			}
		}
		return errors.Join(queueError, retirement, x.host.Detach(ctx))
	}
	return queueError
}

// Complete surviving lifecycle observations before acknowledging Stop. Otherwise
// a lost supervisor reply after Core replacement could reopen a drained queue.
func (x *executionRuntime) finishSupervisors(ctx context.Context) error {
	value, err := x.handler.callback(ctx, "domainObservations", x.handler.defaultUser, nil)
	if err != nil {
		return conversations.JobStorageUnavailable(err.Error())
	}
	for _, value := range values(objectValue(value).Get("active")) {
		call := objectValue(value)
		if call.Get("domain") != "execution-host" || call.Get("command") != "supervise" || call.Get("executionHost") != x.node {
			continue
		}
		user, err := x.handler.userID(stringValue(call.Get("user")))
		if err != nil {
			return err
		}
		next := j.New("domain", "execution-host", "command", "result", "user", user, "callId", call.Get("callId"), "value", true)
		if _, err := x.handler.callback(ctx, "domainObservations", user, j.New("pending", next)); err != nil {
			return conversations.JobStorageUnavailable(err.Error())
		}
	}
	return nil
}
