package conversations

import (
	"context"
	"errors"
	"log"
	"time"
)

func (p *JobExecutor) run(ctx context.Context, job *Object, adopted bool) {
	if errors.Is(context.Cause(ctx), ErrJobDetached) || jobTerminal(job) {
		return
	}
	// Source guards and the canonical claim must survive before a provider can
	// accept an action, not only after its result has returned.
	p.retainCheckpoint()
	if p.host.isDetached() {
		return
	}
	id := str(job.Get("id"))
	var raw any
	var err error
	if job.Get("status") == "pending" {
		if p.host.effects.Poll == nil {
			err = errors.New("External job tracker is unavailable")
		} else {
			observing := ctx
			if job.Get("cancelRequested") == true {
				// Cancellation is already an accepted intent. Its stop and status
				// observations must survive the cancelled caller, including after
				// adoption; replacing this owner still detaches those observers.
				observing = p.host.detached
			}
			if job.Get("cancelRequested") == true && p.host.effects.Cancel != nil {
				if err := p.cancelExternal(observing, job); err != nil {
					log.Printf("External cancellation will retry: %v", err)
				}
			}
			raw, err = jobEffect(func() (*Object, error) { return p.host.effects.Poll(observing, job) })
			var unavailable *JobOutcomeUnknown
			if errors.As(err, &unavailable) {
				p.finished(id)
				p.deferPoll(id, jobStorageDelay)
				return
			}
			if err == nil {
				p.finished(id)
				if obj(raw) != nil {
					p.acceptOutcome(job, raw, nil)
				} else {
					p.deferPoll(id, jobPollDelay)
				}
				return
			}
		}
	} else if ctx.Err() != nil && !adopted {
		err = context.Cause(ctx)
	} else if p.host.effects.Execute == nil {
		err = errors.New("Tool execution is unavailable")
	} else {
		raw, err = jobEffect(func() (any, error) { return p.host.effects.Execute(ctx, job) })
	}
	var failure *Object
	if err != nil {
		if errors.Is(err, ErrJobDetached) || errors.Is(context.Cause(ctx), ErrJobDetached) && errors.Is(err, context.Canceled) {
			return
		}
		var unavailable *JobStorageError
		var unknown *JobOutcomeUnknown
		failure = New("storage", errors.As(err, &unavailable), "outcomeUnknown", errors.As(err, &unknown),
			"aborted", ctx.Err() != nil, "shutdown", errors.Is(context.Cause(ctx), ErrJobShutdown), "message", err.Error())
	}
	p.acceptOutcome(job, raw, failure)
}

func (p *JobExecutor) retainCheckpoint() {
	if p.host.effects.Retain != nil {
		p.save(func() error {
			_, err := jobEffect(func() (bool, error) {
				return true, p.host.effects.Retain(p.host.detached, p.host.owner.Checkpoint())
			})
			return err
		})
	}
}

func (p *JobExecutor) acceptOutcome(job *Object, raw any, failure *Object) {
	p.finished(str(job.Get("id")))
	p.host.owner.retainJobOutcome(p.root, str(job.Get("id")), New("job", job, "raw", raw, "failure", failure))
	p.retainCheckpoint()
	p.settle(job, raw, failure)
}

func (p *JobExecutor) settle(job *Object, raw any, failure *Object) {
	id := str(job.Get("id"))
	p.finished(id)
	if failure != nil {
		var current any
		p.save(func() error { var err error; current, err = p.call("getMetadata", id); return err })
		plan := jobRuntimeError(failure.Copy().Merge(New("jobs", []any{job},
			"partial", raw, "cancelRequested", obj(current).Get("cancelRequested") == true, "now", float64(time.Now().UnixMilli()))), p.runtimeFacts())
		switch plan.Get("action") {
		case "keep":
			if job.Get("status") == "pending" {
				delay := jobPollDelay
				if failure.Get("storage") == true {
					delay = jobStorageDelay
				}
				p.deferPoll(id, delay)
			}
			return
		case "retry":
			if plan.Get("requeue") == true {
				p.save(func() error { _, err := p.call("requeue", id); return err })
			}
			p.host.mu.Lock()
			p.polls[id] = num(plan.Get("retryAt"))
			p.host.mu.Unlock()
			return
		}
		p.save(func() error { _, err := p.call("finish", id, plan.Get("status"), plan.Get("result")); return err })
		return
	}
	if job.Get("status") == "pending" {
		p.save(func() error { _, err := p.call("complete", id, raw); return err })
		return
	}
	// Classification is an existing pure native calculation. Only its accepted
	// result is retried when publication fails; Execute is never called again.
	result := normalizeJobOutcome(raw)
	external := []any{}
	if truth(result.Get("ok")) {
		external = externalJobHandles(job, result, p.runtimeFacts())
	}
	if len(external) > 0 {
		p.save(func() error { _, err := p.call("pending", id, external, result); return err })
	} else {
		p.save(func() error { _, err := p.call("complete", id, result); return err })
	}
}

func (p *JobExecutor) acknowledgeOutcome(job *Object) error {
	if p.host.effects.Acknowledge == nil {
		return nil
	}
	_, err := jobEffect(func() (bool, error) { return true, p.host.effects.Acknowledge(p.host.detached, job) })
	return err
}

func (p *JobExecutor) settled(job *Object) {
	// Completed physical resources are reusable while a lost acknowledgement
	// is retried. The accepted result stays retained until that acknowledgement.
	if !p.save(func() error { return p.release(job) }) || !p.save(func() error { return p.acknowledgeOutcome(job) }) {
		return
	}
	p.host.owner.retainJobOutcome(p.root, str(job.Get("id")), nil)
	p.retainCheckpoint()
}

func (p *JobExecutor) subscribe(id string) (chan *Object, func()) {
	channel := make(chan *Object, 1)
	p.host.mu.Lock()
	if p.waiters[id] == nil {
		p.waiters[id] = map[chan *Object]bool{}
	}
	p.waiters[id][channel] = true
	p.host.mu.Unlock()
	return channel, func() {
		p.host.mu.Lock()
		delete(p.waiters[id], channel)
		if len(p.waiters[id]) == 0 {
			delete(p.waiters, id)
		}
		p.host.mu.Unlock()
		if p.host.effects.Deliver != nil {
			p.kick()
		}
	}
}

// Dispatch installs its waiter before any supervisor can claim the new action.
// This retains immediate completions even if delivery retires the saved result.
func (p *JobExecutor) Dispatch(ctx context.Context, input *Object) (*Object, error) {
	return p.dispatch(ctx, input, false)
}

// DispatchCallback waits for the callback's canonical outcome. An accepted
// external action stays pending under this same host's supervision; model-facing
// Dispatch continues waiting for that action's terminal outcome.
func (p *JobExecutor) DispatchCallback(ctx context.Context, input *Object) (*Object, error) {
	return p.dispatch(ctx, input, true)
}

func (p *JobExecutor) dispatch(ctx context.Context, input *Object, callback bool) (*Object, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	p.admitMu.Lock()
	if ctx.Err() != nil {
		p.admitMu.Unlock()
		return nil, context.Cause(ctx)
	}
	job, err := p.Enqueue(input)
	if err != nil {
		p.admitMu.Unlock()
		return job, err
	}
	id := str(job.Get("id"))
	completed, unsubscribe := p.subscribe(id)
	p.admitMu.Unlock()
	defer unsubscribe()
	stopCancellation := context.AfterFunc(ctx, func() {
		if errors.Is(context.Cause(ctx), ErrJobShutdown) || errors.Is(context.Cause(ctx), ErrJobDetached) {
			return
		}
		if _, err := p.Cancel(context.Background(), id); err != nil {
			log.Printf("Tool cancellation will retry: %v", err)
		}
	})
	defer stopCancellation()
	return p.wait(ctx, id, completed, callback)
}

func (p *JobExecutor) Wait(ctx context.Context, id string) (*Object, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	completed, unsubscribe := p.subscribe(id)
	defer unsubscribe()
	return p.wait(ctx, id, completed, false)
}

func (p *JobExecutor) wait(ctx context.Context, id string, completed <-chan *Object, callback bool) (*Object, error) {
	job, err := p.waitCompletion(ctx, id, completed, callback)
	if err == nil {
		p.acknowledgeFailure(id)
		if p.host.effects.Publish != nil {
			retaining, cancel := context.WithCancel(ctx)
			defer cancel()
			stop := context.AfterFunc(p.host.detached, cancel)
			defer stop()
			for {
				_, err := jobEffect(func() (bool, error) { return true, p.host.effects.Publish(retaining, job) })
				if err == nil {
					break
				}
				log.Printf("Foreground tool result remains available while its reply is retained: %v", err)
				timer := time.NewTimer(jobStorageDelay)
				select {
				case <-retaining.Done():
					timer.Stop()
					if p.host.isDetached() {
						return nil, ErrJobDetached
					}
					if errors.Is(ctx.Err(), context.DeadlineExceeded) {
						return nil, errors.New("Tool job is still running; waiting timed out. Do not submit a duplicate.")
					}
					return nil, context.Cause(ctx)
				case <-p.host.stopDone:
					timer.Stop()
					return nil, ErrJobShutdown
				case <-timer.C:
				}
			}
		}
	}
	return job, err
}

func (p *JobExecutor) acknowledgeFailure(id string) {
	p.save(func() error {
		row, err := p.call("files.get", id)
		if err != nil {
			return err
		}
		event := obj(obj(row).Get("event"))
		if event.Get("kind") == "failure" {
			_, err = p.call("dismissFailure", event.Get("id"))
		}
		return err
	})
}

func (p *JobExecutor) waitCompletion(ctx context.Context, id string, completed <-chan *Object, callback bool) (*Object, error) {
	for {
		select {
		case job := <-completed:
			return job, nil
		default:
		}
		value, err := p.call("getMetadata", id)
		if value != nil && obj(obj(value).Get("owner")).Get("userId") != p.user {
			return nil, errors.New("Tool job not found")
		}
		var unavailable *JobStorageError
		if err != nil && !errors.As(err, &unavailable) {
			return nil, err
		}
		if err == nil && (value == nil || jobTerminal(obj(value)) || callback && obj(value).Get("status") == "pending") {
			var job any
			if value != nil {
				job, err = p.call("get", id)
			}
			select {
			case job := <-completed:
				return job, nil
			default:
			}
			if err == nil && job != nil {
				return obj(job), nil
			}
			if err == nil {
				return nil, errors.New("Tool job is no longer pending; its output belongs to the caller or media library")
			}
		}
		p.kick()
		timer := time.NewTimer(jobWaitDelay)
		select {
		case job := <-completed:
			timer.Stop()
			return job, nil
		case <-ctx.Done():
			timer.Stop()
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("Tool job is still running; waiting timed out. Do not submit a duplicate.")
			}
			return nil, context.Cause(ctx)
		case <-p.host.detached.Done():
			timer.Stop()
			return nil, ErrJobDetached
		case <-p.host.stopDone:
			timer.Stop()
			return nil, ErrJobShutdown
		case <-timer.C:
		}
	}
}

func (p *JobExecutor) Cancel(ctx context.Context, id string) (*Object, error) {
	p.host.mu.Lock()
	if p.host.isDetached() {
		p.host.mu.Unlock()
		return nil, ErrJobDetached
	}
	select {
	case <-p.host.stopDone:
		p.host.mu.Unlock()
		// Draining the execution host does not discard a late user request.
		// Persist it without starting another provider; replacement owns the
		// physical settlement and must observe this flag before execution.
		job, err := p.owned(id)
		if err != nil || jobTerminal(job) {
			return job, err
		}
		if _, err := p.call("requestCancellation", id); err != nil {
			return nil, err
		}
		if job.Get("status") == "queued" {
			// No physical action can start before its canonical running claim.
			// Settle unstarted work without reopening admission after drain.
			value, err := p.call("finish", id, "cancelled", New("ok", false, "text", "Tool job cancelled."))
			if err != nil {
				return nil, err
			}
			p.settled(obj(value))
			return obj(value), nil
		}
		return p.owned(id)
	default:
	}
	work := p.cancellations[id]
	if work == nil {
		work = &jobCancellation{done: make(chan struct{})}
		p.cancellations[id] = work
		go func() {
			work.result, work.err = p.cancel(id)
			p.host.mu.Lock()
			delete(p.cancellations, id)
			close(work.done)
			p.host.mu.Unlock()
		}()
	}
	p.host.mu.Unlock()
	select {
	case <-work.done:
		return obj(clone(work.result)), work.err
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}

func (p *JobExecutor) cancel(id string) (*Object, error) {
	job, err := p.owned(id)
	if err != nil {
		return nil, err
	}
	initial, err := jobRuntimeCancel(New("job", job))
	if err != nil || initial.Get("action") == "done" {
		return job, err
	}
	if initial.Get("action") == "notice" {
		row, err := p.call("files.get", id)
		if err != nil {
			return nil, err
		}
		if event := obj(obj(row).Get("event")); event != nil {
			_, err = p.call("dismissFailure", event.Get("id"))
		}
		return obj(initial.Get("result")), err
	}
	completed, unsubscribe := p.subscribe(id)
	defer unsubscribe()
	if _, err := p.call("requestCancellation", id); err != nil {
		return nil, err
	}
	if err := p.adopt([]any{job}); err != nil {
		return nil, err
	}
	p.host.mu.Lock()
	active := p.active[id]
	p.host.mu.Unlock()
	if active != nil {
		active.cancel(context.Canceled)
	}
	if len(arr(job.Get("external"))) > 0 && p.host.effects.Cancel != nil {
		if err := p.cancelExternal(p.host.detached, job); err != nil {
			return nil, err
		}
	}
	if active != nil {
		<-active.done
	}
	if p.host.isDetached() {
		return nil, ErrJobDetached
	}
	current, err := p.call("get", id)
	if err != nil {
		return nil, err
	}
	if current == nil {
		select {
		case current = <-completed:
		default:
		}
	}
	plan, err := jobRuntimeCancel(New("phase", "after", "job", current, "previous", job, "canPoll", p.host.effects.Poll != nil))
	if err != nil {
		return nil, err
	}
	if len(arr(plan.Get("late"))) > 0 && p.host.effects.Cancel != nil {
		late := obj(current).Copy().Merge(New("external", plan.Get("late")))
		if err := p.cancelExternal(p.host.detached, late); err != nil {
			return nil, err
		}
	}
	if plan.Get("poll") == true {
		outcome, err := jobEffect(func() (*Object, error) { return p.host.effects.Poll(p.host.detached, obj(current)) })
		if err != nil {
			return nil, err
		}
		if outcome != nil {
			p.acceptOutcome(obj(current), outcome, nil)
		}
	} else if plan.Get("finish") == true {
		result := New("ok", false, "text", "Tool job cancelled.")
		if partial := obj(obj(current).Get("result")); partial != nil {
			result = partial.Copy().Merge(New("ok", false, "data", obj(partial.Get("data")).Copy().Merge(New("cancelled", true))))
			if str(result.Get("text")) == "" {
				result.Set("text", "Tool job cancelled.")
			}
		}
		if _, err := p.call("finish", id, "cancelled", result); err != nil {
			return nil, err
		}
	}
	result, err := p.call("get", id)
	if result == nil {
		select {
		case result = <-completed:
		default:
			result = current
		}
	}
	if err == nil {
		p.settled(obj(result))
	}
	return obj(result), err
}

func (h *JobHost) Stop(ctx context.Context) error {
	if h.isDetached() {
		return ErrJobDetached
	}
	h.stopOnce.Do(func() {
		h.mu.Lock()
		h.stopping = true
		profiles, active := []*JobExecutor{}, []*jobExecution{}
		for _, profile := range h.profiles {
			profiles = append(profiles, profile)
			for _, entry := range profile.active {
				active = append(active, entry)
			}
		}
		h.mu.Unlock()
		for _, entry := range active {
			entry.cancel(ErrJobShutdown)
		}
		go func() {
			for _, entry := range active {
				<-entry.done
			}
			for _, profile := range profiles {
				profile.admitMu.Lock()
				profile.admitMu.Unlock()
				profile.tickMu.Lock()
				h.mu.Lock()
				ids := []string{}
				for id := range profile.delivered {
					ids = append(ids, id)
				}
				h.mu.Unlock()
				for _, id := range ids {
					profile.save(func() error { return profile.markDelivered(id) })
				}
				profile.tickMu.Unlock()
			}
			for {
				h.leaseMu.Lock()
				h.mu.Lock()
				if h.isDetached() {
					h.mu.Unlock()
					h.leaseMu.Unlock()
					return
				}
				cancellations := []*jobCancellation{}
				for _, profile := range profiles {
					for _, work := range profile.cancellations {
						cancellations = append(cancellations, work)
					}
				}
				if len(cancellations) == 0 {
					clear(h.resources)
					close(h.stopDone)
				}
				h.mu.Unlock()
				h.leaseMu.Unlock()
				if len(cancellations) == 0 {
					return
				}
				for _, work := range cancellations {
					<-work.done
				}
			}
		}()
	})
	select {
	case <-h.stopDone:
		return nil
	case <-h.detached.Done():
		return ErrJobDetached
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

// Wait observes the host lifetime without changing admission or physical work.
func (h *JobHost) Wait(ctx context.Context) error {
	select {
	case <-h.stopDone:
		return nil
	case <-h.detached.Done():
		return ErrJobDetached
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

// Detach replaces only this Go owner. It stops local observers and supervision,
// while accepted physical calls remain with their surviving provider handles.
// Full application shutdown must use Stop while that listener is still alive.
func (h *JobHost) Detach(ctx context.Context) error {
	h.detachOnce.Do(func() {
		h.mu.Lock()
		h.stopping = true
		h.detachCancel(ErrJobDetached)
		profiles, active := []*JobExecutor{}, []*jobExecution{}
		for _, profile := range h.profiles {
			profiles = append(profiles, profile)
			for _, entry := range profile.active {
				active = append(active, entry)
			}
		}
		h.mu.Unlock()
		for _, entry := range active {
			entry.cancel(ErrJobDetached)
		}
		go func() {
			for _, entry := range active {
				<-entry.done
			}
			for _, profile := range profiles {
				profile.admitMu.Lock()
				profile.admitMu.Unlock()
				profile.tickMu.Lock()
				profile.tickMu.Unlock()
			}
			for {
				h.mu.Lock()
				cancellations := []*jobCancellation{}
				for _, profile := range profiles {
					for _, work := range profile.cancellations {
						cancellations = append(cancellations, work)
					}
				}
				h.mu.Unlock()
				if len(cancellations) == 0 {
					close(h.detachDone)
					return
				}
				for _, work := range cancellations {
					<-work.done
				}
			}
		}()
	})
	select {
	case <-h.detachDone:
	case <-ctx.Done():
		return context.Cause(ctx)
	}
	if h.effects.Retain == nil {
		return nil
	}
	for {
		_, err := jobEffect(func() (bool, error) { return true, h.effects.Retain(ctx, h.owner.Checkpoint()) })
		if err == nil {
			return nil
		}
		log.Printf("Execution-owner handoff retains its original checkpoint: %v", err)
		timer := time.NewTimer(jobStorageDelay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return context.Cause(ctx)
		}
	}
}
