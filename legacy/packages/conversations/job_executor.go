package conversations

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"
)

// JobEffects are the actual provider/application calls. Admission, execution
// lifetime, resource ownership and settlement stay with JobHost.
type JobEffects struct {
	Execute func(context.Context, *Object) (any, error)
	// Adopt only observes an existing invocation/receipt. Returning true proves
	// Execute can attach to that accepted action without dispatching another one.
	Adopt  func(context.Context, *Object) (bool, error)
	Retain func(context.Context, *Object) error
	// Acknowledge retires the original invocation receipt only after its result
	// or external handle has reached the canonical record.
	Acknowledge         func(context.Context, *Object) error
	AcknowledgeDelivery func(context.Context, *Object) error
	Publish             func(context.Context, *Object) error
	Poll                func(context.Context, *Object) (*Object, error)
	Cancel              func(context.Context, *Object) error
	Deliver             func(context.Context, *Object) (bool, error)
	Continue            func(context.Context, string) error
}

type jobLease struct{ root, id string }

type JobHost struct {
	mu               sync.Mutex
	leaseMu          sync.Mutex
	owner            *Owner
	effects          JobEffects
	facts            *Object
	concurrency      int
	profiles         map[string]*JobExecutor
	profileOrder     []string
	resources        map[string]jobLease
	initializing     bool
	stopping         bool
	admissionStopped bool
	detached         context.Context
	detachCancel     context.CancelCauseFunc
	detachOnce       sync.Once
	detachDone       chan struct{}
	stopOnce         sync.Once
	stopDone         chan struct{}
}

type jobExecution struct {
	cancel      context.CancelCauseFunc
	done        chan struct{}
	coordinator bool
	finished    bool
	direct      bool
}

type jobCancellation struct {
	done   chan struct{}
	result *Object
	err    error
}

type JobExecutor struct {
	host          *JobHost
	user, root    string
	tickMu        sync.Mutex
	kickPending   atomic.Bool
	admitMu       sync.Mutex
	active        map[string]*jobExecution
	cancellations map[string]*jobCancellation
	waiters       map[string]map[chan *Object]bool
	delivered     map[string]*Object
	polls         map[string]float64
	recovered     bool
	cleanedAt     time.Time
}

var ErrJobShutdown = errors.New("Service shutting down; retain accepted work for recovery")
var ErrJobDetached = errors.New("Execution owner replacing; retain physical invocations for reattachment")

// JobOutcomeUnknown preserves uncertainty reported by a physical provider.
type JobOutcomeUnknown struct{ Err error }

func (e *JobOutcomeUnknown) Error() string        { return e.Err.Error() }
func (e *JobOutcomeUnknown) Unwrap() error        { return e.Err }
func (e *JobOutcomeUnknown) OutcomeUnknown() bool { return true }

func jobEffect[T any](call func() (T, error)) (value T, err error) {
	defer func() {
		if failure := recover(); failure != nil {
			log.Printf("Tool callback panicked (%T); accepted work retained.\n%s", failure, debug.Stack())
			err = &JobOutcomeUnknown{Err: errors.New("Tool callback failed; its external outcome is unknown. Inspect the target before repeating this action.")}
		}
	}()
	return call()
}

func (p *JobExecutor) cancelExternal(ctx context.Context, job *Object) error {
	if p.host.effects.Cancel == nil {
		return nil
	}
	_, err := jobEffect(func() (bool, error) { return true, p.host.effects.Cancel(ctx, job) })
	return err
}

func NewJobHost(owner *Owner, effects JobEffects, facts *Object, concurrency int) *JobHost {
	detached, detachCancel := context.WithCancelCause(context.Background())
	return &JobHost{owner: owner, effects: effects, facts: obj(clone(facts)), concurrency: concurrency, initializing: truth(facts.Get("initializing")),
		profiles: map[string]*JobExecutor{}, resources: map[string]jobLease{}, stopDone: make(chan struct{}), detached: detached, detachCancel: detachCancel, detachDone: make(chan struct{})}
}

// ObservationContext ends when this execution owner is detached, independently
// of an invocation's earlier user cancellation. Physical work keeps its handle.
func (h *JobHost) ObservationContext() context.Context { return h.detached }

// Idle observes this same host's discovery and active handles. Canonical queued
// work is checked by its store; an unfinished direct call also keeps drain open.
func (h *JobHost) Idle() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.initializing {
		return false
	}
	for _, profile := range h.profiles {
		if len(profile.active) != 0 {
			return false
		}
	}
	return true
}

// StopAdmission freezes new work while existing invocations are reattached and
// drained. Discovery/adoption stays available; it cannot dispatch queued jobs.
func (h *JobHost) StopAdmission() {
	h.leaseMu.Lock()
	defer h.leaseMu.Unlock()
	h.mu.Lock()
	h.admissionStopped = true
	h.mu.Unlock()
}

func (h *JobHost) Profile(user, root string) (*JobExecutor, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if p := h.profiles[root]; p != nil {
		if p.user != user {
			return nil, errors.New("Tool job owner does not match the execution context")
		}
		return p, nil
	}
	if h.stopping {
		return nil, ErrJobShutdown
	}
	p := &JobExecutor{host: h, user: user, root: root, active: map[string]*jobExecution{},
		cancellations: map[string]*jobCancellation{}, waiters: map[string]map[chan *Object]bool{},
		delivered: map[string]*Object{}, polls: map[string]float64{}}
	h.profiles[root] = p
	h.profileOrder = append(h.profileOrder, root)
	return p, nil
}

func (p *JobExecutor) call(method string, args ...any) (any, error) {
	q := New("op", "job", "root", p.root, "method", method, "args", args, "now", float64(time.Now().UnixMilli()))
	value := p.host.owner.JobCall(q)
	p.host.mu.Lock()
	for _, item := range arr(value.Get("completed")) {
		job := obj(item)
		for waiter := range p.waiters[str(job.Get("id"))] {
			select {
			case waiter <- obj(clone(job)):
			default:
			}
		}
	}
	p.host.mu.Unlock()
	if value.Has("error") {
		if value.Get("storage") == true {
			return nil, jobStorage(str(value.Get("error")))
		}
		return nil, errors.New(str(value.Get("error")))
	}
	return value.Get("value"), nil
}

func (p *JobExecutor) runtimeFacts() *Object {
	p.host.mu.Lock()
	defer p.host.mu.Unlock()
	return p.host.facts.Copy().Merge(New("initializing", p.host.initializing))
}

// RunDirect tracks an immediate native callback in this same host's lifecycle.
// Its existing invocation receipt owns recovery; there is no queued record or
// ordinary slot, and Stop/Detach still cancel and await its live execution.
func (p *JobExecutor) RunDirect(ctx context.Context, id string, invoke func(context.Context) (any, error)) (any, error) {
	return p.direct(ctx, id, nil, invoke)
}

// Cancellation uses the same active entry even if it arrives before Invoke.
// The idle callback retains that intent in the existing invocation receipt.
func (p *JobExecutor) CancelDirect(ctx context.Context, id string, cause error, idle func(context.Context) (any, error)) (any, error) {
	return p.direct(ctx, id, cause, idle)
}

func (p *JobExecutor) direct(ctx context.Context, id string, cause error, invoke func(context.Context) (any, error)) (any, error) {
	for {
		p.host.mu.Lock()
		if existing := p.active[id]; existing != nil {
			if cause != nil {
				existing.cancel(cause)
				p.host.mu.Unlock()
				return true, nil
			}
			p.host.mu.Unlock()
			select {
			case <-existing.done:
				continue
			case <-ctx.Done():
				return nil, context.Cause(ctx)
			}
		}
		if p.host.isDetached() || cause == nil && (p.host.stopping || p.host.admissionStopped) || ctx.Err() != nil {
			p.host.mu.Unlock()
			if p.host.isDetached() {
				return nil, ErrJobDetached
			}
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			return nil, ErrJobShutdown
		}
		call, cancel := context.WithCancelCause(ctx)
		entry := &jobExecution{cancel: cancel, done: make(chan struct{}), coordinator: true, direct: true}
		p.active[id] = entry
		p.host.mu.Unlock()
		defer cancel(nil)
		defer p.finishEntry(id, entry)
		return jobEffect(func() (any, error) { return invoke(call) })
	}
}

func (p *JobExecutor) activeFacts() *Object {
	p.host.mu.Lock()
	defer p.host.mu.Unlock()
	active := New()
	for id, entry := range p.active {
		active.Set(id, entry.coordinator || entry.finished)
	}
	return active
}

func (p *JobExecutor) Enqueue(input *Object) (*Object, error) {
	if p.host.isDetached() {
		return nil, ErrJobDetached
	}
	p.host.mu.Lock()
	stopping := p.host.stopping || p.host.admissionStopped
	p.host.mu.Unlock()
	owner := obj(input.Get("owner"))
	if owner.Get("userId") != p.user {
		return nil, errors.New("Tool job owner does not match the execution context")
	}
	if stopping {
		// Reconnecting observers can still retrieve their existing action during
		// drain. Resolving an existing ID cannot grant a new admission.
		value, err := p.call("files.byCall", str(owner.Get("runId"))+":"+str(input.Get("callId")), owner.Get("sessionId"))
		if err != nil {
			return nil, err
		}
		if record := obj(value); record != nil {
			value, err := p.call("get", record.Get("id"))
			if err != nil {
				return nil, err
			}
			job := obj(value)
			if job != nil && job.Get("name") == input.Get("name") && string(Encode(job.Get("args"))) == string(Encode(input.Get("args"))) {
				return job, nil
			}
		}
		return nil, ErrJobShutdown
	}
	value, err := p.call("create", input)
	return obj(value), err
}

func (p *JobExecutor) RestoreReservations() error {
	if p.host.isDetached() {
		return ErrJobDetached
	}
	p.tickMu.Lock()
	defer p.tickMu.Unlock()
	jobs, err := p.call("listMetadata", []any{"running", "pending"})
	if err != nil {
		return err
	}
	if err := p.adopt(arr(jobs)); err != nil {
		return err
	}
	plan := jobRuntimeRecovery(New("jobs", jobs), p.runtimeFacts())
	p.reserve(obj(plan.Get("reservations")))
	return nil
}

func (p *JobExecutor) reserve(reservations *Object) {
	p.host.leaseMu.Lock()
	defer p.host.leaseMu.Unlock()
	for _, key := range reservations.Keys() {
		p.host.resources[key] = jobLease{p.root, str(reservations.Get(key))}
	}
}

func (p *JobExecutor) Recover() error {
	p.tickMu.Lock()
	defer p.tickMu.Unlock()
	return p.recover()
}

func (p *JobExecutor) recover() error {
	if p.host.isDetached() {
		return ErrJobDetached
	}
	// Publication may have reached disk just before Core lost its reply. The
	// canonical result supersedes that old returned-outcome observation.
	cleared := false
	for _, id := range p.host.owner.jobOutcomeIDs(p.root) {
		p.host.mu.Lock()
		active := p.active[id] != nil
		p.host.mu.Unlock()
		if active {
			continue
		}
		metadata, err := p.call("getMetadata", id)
		if err != nil {
			return err
		}
		if metadata == nil || jobTerminal(obj(metadata)) {
			if job := p.host.owner.jobOutcomeJob(p.root, id); job != nil {
				if err := p.acknowledgeOutcome(job); err != nil {
					return err
				}
			}
			p.host.owner.retainJobOutcome(p.root, id, nil)
			cleared = true
		}
	}
	if cleared {
		p.retainCheckpoint()
	}
	if _, err := p.call("pruneFinished"); err != nil {
		return err
	}
	if !p.recovered {
		if _, err := p.call("recoverFailures"); err != nil {
			return err
		}
		p.recovered = true
	}
	jobs, err := p.call("listMetadata", []any{"running", "pending"})
	if err != nil {
		return err
	}
	if err := p.adopt(arr(jobs)); err != nil {
		return err
	}
	plan := jobRuntimeRecovery(New("jobs", jobs, "active", p.activeFacts()), p.runtimeFacts())
	for _, item := range arr(plan.Get("interrupted")) {
		if p.host.isDetached() {
			return ErrJobDetached
		}
		step := obj(item)
		job := obj(arr(jobs)[int(num(step.Get("index")))])
		if _, err := p.call("recoverJob", job.Get("id"), step.Get("resume")); err != nil {
			log.Printf("Tool job recovery will retry: %v", err)
		}
	}
	p.reserve(obj(plan.Get("reservations")))
	return nil
}

// Adoption precedes interrupted-job policy and the host-wide admission barrier.
// A surviving physical handle or returned outcome is still active execution,
// even when its original Go goroutine no longer exists.
func (p *JobExecutor) adopt(jobs []any) error {
	p.admitMu.Lock()
	defer p.admitMu.Unlock()
	for _, item := range jobs {
		metadata := obj(item)
		id := str(metadata.Get("id"))
		if metadata.Get("status") != "running" && metadata.Get("status") != "pending" {
			continue
		}
		p.host.mu.Lock()
		skip := p.host.stopping || p.active[id] != nil
		p.host.mu.Unlock()
		if skip {
			continue
		}
		outcome := p.host.owner.jobOutcome(p.root, id)
		if p.host.effects.Adopt == nil && outcome == nil {
			continue
		}
		full, err := p.call("get", id)
		if err != nil {
			return err
		}
		job := obj(full)
		if job.Get("status") != "running" && job.Get("status") != "pending" {
			continue
		}
		accepted := outcome != nil
		if !accepted && p.host.effects.Adopt != nil {
			accepted, err = jobEffect(func() (bool, error) { return p.host.effects.Adopt(p.host.detached, job) })
		}
		if err != nil {
			return err
		}
		if !accepted {
			continue
		}
		class := jobPolicyClass(job, p.runtimeFacts())
		resources := arr(job.Get("resources"))
		if job.Get("status") == "pending" && !truth(class.Get("hold")) {
			resources = nil
		}
		ctx, cancel := context.WithCancelCause(context.Background())
		if job.Get("cancelRequested") == true {
			cancel(context.Canceled)
		}
		entry := &jobExecution{cancel: cancel, done: make(chan struct{}), coordinator: truth(class.Get("coordinator"))}
		p.host.leaseMu.Lock()
		for _, key := range resources {
			if lease, held := p.host.resources[str(key)]; held && lease != (jobLease{p.root, id}) {
				p.host.leaseMu.Unlock()
				cancel(nil)
				return errors.New("Accepted tool execution is waiting for its original resource ownership to be reconciled")
			}
		}
		p.host.mu.Lock()
		if p.host.stopping {
			p.host.mu.Unlock()
			p.host.leaseMu.Unlock()
			cancel(ErrJobShutdown)
			return ErrJobShutdown
		}
		p.active[id] = entry
		for _, key := range resources {
			p.host.resources[str(key)] = jobLease{p.root, id}
		}
		p.host.mu.Unlock()
		p.host.leaseMu.Unlock()
		go func() {
			defer p.finishEntry(id, entry)
			if outcome != nil {
				p.settle(obj(outcome.Get("job")), outcome.Get("raw"), obj(outcome.Get("failure")))
			} else {
				p.run(ctx, job, true)
			}
			p.settled(job)
		}()
	}
	return nil
}

func (h *JobHost) resourcesAvailable() bool {
	h.mu.Lock()
	roots := []any{}
	for root := range h.profiles {
		roots = append(roots, root)
	}
	h.mu.Unlock()
	value := h.owner.JobCall(New("method", "available", "roots", roots))
	return !value.Has("error") && value.Get("value") == true
}

// Tick serializes this profile's plan and delivery, but never waits for an
// executing effect. Other profiles share the same physical resource leases.
func (p *JobExecutor) Tick() error {
	if !p.tickMu.TryLock() {
		p.kick()
		return nil
	}
	defer p.tickMu.Unlock()
	return p.tick()
}

func (p *JobExecutor) kick() {
	// Coalesce overlapping wakeups, but retain one until a busy snapshot or
	// delivery releases its slot. Dropping it could strand a new admission.
	if !p.kickPending.CompareAndSwap(false, true) {
		return
	}
	go func() {
		p.tickMu.Lock()
		defer p.tickMu.Unlock()
		p.kickPending.Store(false)
		if err := p.tick(); err != nil {
			log.Printf("Tool queue supervision will retry: %v", err)
		}
	}()
}

func (p *JobExecutor) tick() error {
	p.host.mu.Lock()
	stopping := p.host.stopping
	p.host.mu.Unlock()
	if stopping {
		return nil
	}
	if err := p.schedule(); err != nil {
		return err
	}
	return p.deliver()
}

func (p *JobExecutor) schedule() error {
	p.admitMu.Lock()
	defer p.admitMu.Unlock()
	p.host.mu.Lock()
	stopping := p.host.stopping || p.host.admissionStopped
	polls := New()
	for id, deadline := range p.polls {
		polls.Set(id, deadline)
	}
	p.host.mu.Unlock()
	if stopping {
		return nil
	}
	value, err := p.call("runtimePlan", New("active", p.activeFacts(), "polls", polls,
		"now", float64(time.Now().UnixMilli()), "concurrency", p.host.concurrency), p.runtimeFacts())
	if err != nil {
		return err
	}
	plan := obj(value)
	p.host.mu.Lock()
	for _, id := range arr(plan.Get("expired")) {
		delete(p.polls, str(id))
	}
	p.host.mu.Unlock()
	p.reserve(obj(plan.Get("reservations")))
	available, slots := p.host.resourcesAvailable(), num(plan.Get("slots"))
	for _, item := range arr(plan.Get("ready")) {
		step := obj(item)
		job := obj(step.Get("job"))
		if step.Has("error") {
			log.Printf("Tool job scheduling will retry: %v", step.Get("error"))
			continue
		}
		if step.Get("cancel") == true {
			if _, err := p.call("finish", job.Get("id"), "cancelled", New("ok", false, "text", "Tool job cancelled before execution.")); err != nil {
				log.Printf("Tool cancellation publication will retry: %v", err)
			}
			continue
		}
		coordinator := truth(step.Get("coordinator"))
		if !coordinator && slots == 0 || step.Get("admission") == nil {
			continue
		}
		ctx, cancel := context.WithCancelCause(context.Background())
		entry := &jobExecution{cancel: cancel, done: make(chan struct{}), coordinator: coordinator}
		id := str(job.Get("id"))
		p.host.mu.Lock()
		if p.host.stopping || p.host.admissionStopped {
			p.host.mu.Unlock()
			cancel(ErrJobShutdown)
			break
		}
		p.active[id] = entry
		p.host.mu.Unlock()
		admitted, claimError := p.claim(job, obj(step.Get("admission")), available)
		if claimError == nil && !admitted {
			p.finishEntry(id, entry)
			continue
		}
		if !coordinator {
			slots--
		}
		go func() {
			defer p.finishEntry(id, entry)
			for claimError != nil {
				if p.host.isDetached() {
					return
				}
				log.Printf("Tool job admission acknowledgement will retry: %v", claimError)
				admitted, claimError = p.claim(job, obj(step.Get("admission")), p.host.resourcesAvailable())
				if claimError != nil {
					if !p.retrySettlement() {
						return
					}
				}
			}
			if !admitted {
				return
			}
			if p.host.isDetached() {
				return
			}
			full, err := p.call("get", id)
			if err != nil || full == nil {
				p.finished(id)
				p.deferPoll(id, jobStorageDelay)
				if job.Get("status") == "queued" {
					p.save(func() error { _, err := p.call("requeue", id); return err })
				}
				p.save(func() error { return p.release(job) })
				return
			}
			p.run(ctx, obj(full), false)
			p.settled(obj(full))
		}()
	}
	if _, err := p.call("pruneFinished"); err != nil {
		return err
	}
	return nil
}

func (p *JobExecutor) claim(job, admission *Object, available bool) (bool, error) {
	p.host.leaseMu.Lock()
	defer p.host.leaseMu.Unlock()
	resources := New()
	for key, lease := range p.host.resources {
		resources.Set(key, lease.id)
	}
	p.host.mu.Lock()
	closed := p.host.admissionStopped
	p.host.mu.Unlock()
	value, err := p.call("schedule", job, resources, admission, available, closed)
	if err == nil && value == true && job.Get("status") == "queued" {
		for _, key := range arr(job.Get("resources")) {
			p.host.resources[str(key)] = jobLease{p.root, str(job.Get("id"))}
		}
	}
	return value == true, err
}

func (p *JobExecutor) release(job *Object) error {
	value, err := p.call("release", job.Get("id"), p.runtimeFacts())
	if err != nil {
		return err
	}
	plan := obj(value)
	if plan.Get("clearPoll") == true {
		p.host.mu.Lock()
		delete(p.polls, str(job.Get("id")))
		p.host.mu.Unlock()
	}
	if plan.Get("hold") != true {
		p.host.leaseMu.Lock()
		for _, key := range arr(job.Get("resources")) {
			if p.host.resources[str(key)] == (jobLease{p.root, str(job.Get("id"))}) {
				delete(p.host.resources, str(key))
			}
		}
		p.host.leaseMu.Unlock()
	}
	return nil
}

func (h *JobHost) isDetached() bool {
	return h.detached.Err() != nil
}

func (p *JobExecutor) retrySettlement() bool {
	timer := time.NewTimer(jobStorageDelay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-p.host.detached.Done():
		return false
	}
}

func (p *JobExecutor) save(write func() error) bool {
	for {
		if p.host.isDetached() {
			return false
		}
		if err := write(); err == nil {
			return true
		} else {
			log.Printf("Tool job settlement will retry without repeating execution: %v", err)
		}
		if !p.retrySettlement() {
			return false
		}
	}
}

func (p *JobExecutor) finished(id string) {
	p.host.mu.Lock()
	defer p.host.mu.Unlock()
	if entry := p.active[id]; entry != nil {
		entry.finished = true
	}
}

func (p *JobExecutor) deferPoll(id string, delay time.Duration) {
	p.host.mu.Lock()
	defer p.host.mu.Unlock()
	p.polls[id] = float64(time.Now().Add(delay).UnixMilli())
}

func (p *JobExecutor) finishEntry(id string, entry *jobExecution) {
	p.host.mu.Lock()
	if p.active[id] == entry {
		delete(p.active, id)
	}
	close(entry.done)
	p.host.mu.Unlock()
	entry.cancel(nil)
	if !entry.direct {
		if err := p.Tick(); err != nil {
			log.Printf("Tool queue dispatch will retry: %v", err)
		}
	}
}

// AcknowledgeDelivery records a caller's terminal handoff. Retirement uses the
// same retry path as background delivery, after execution and observers release
// the canonical result. A returned external handle is not a terminal handoff.
func (p *JobExecutor) AcknowledgeDelivery(id string) error {
	value, err := p.call("getMetadata", id)
	if err != nil || value == nil {
		return err
	}
	job := obj(value)
	if obj(job.Get("owner")).Get("userId") != p.user {
		return errors.New("Tool job not found")
	}
	if !jobTerminal(job) {
		return nil
	}
	p.host.mu.Lock()
	p.delivered[id] = obj(clone(job))
	p.host.mu.Unlock()
	p.kick()
	return nil
}

func (p *JobExecutor) markDelivered(id string) error {
	p.host.mu.Lock()
	job := p.delivered[id]
	busy := p.active[id] != nil || len(p.waiters[id]) > 0
	p.host.mu.Unlock()
	if busy {
		return nil
	}
	_, err := p.call("markDelivered", id)
	if err == nil && job != nil && p.host.effects.AcknowledgeDelivery != nil {
		_, err = jobEffect(func() (bool, error) { return true, p.host.effects.AcknowledgeDelivery(p.host.detached, job) })
	}
	if err == nil {
		p.host.mu.Lock()
		delete(p.delivered, id)
		p.host.mu.Unlock()
	}
	return err
}

func (p *JobExecutor) deliver() error {
	if p.host.effects.Deliver != nil {
		rows, err := p.call("undelivered")
		if err != nil {
			return err
		}
		for _, row := range arr(rows) {
			job := obj(row)
			id := str(job.Get("id"))
			p.host.mu.Lock()
			skip, stopping := p.active[id] != nil || p.delivered[id] != nil || len(p.waiters[id]) > 0, p.host.stopping
			p.host.mu.Unlock()
			if stopping {
				break
			}
			if skip {
				continue
			}
			accepted, err := jobEffect(func() (bool, error) { return p.host.effects.Deliver(p.host.detached, job) })
			if err != nil {
				log.Printf("Tool result delivery will retry: %v", err)
			} else if accepted {
				p.host.mu.Lock()
				p.delivered[id] = obj(clone(job))
				p.host.mu.Unlock()
			}
		}
	}
	p.host.mu.Lock()
	ids := make([]string, 0, len(p.delivered))
	for id := range p.delivered {
		ids = append(ids, id)
	}
	p.host.mu.Unlock()
	for _, id := range ids {
		if err := p.markDelivered(id); err != nil {
			log.Printf("Tool delivery acknowledgement will retry: %v", err)
		}
	}
	return nil
}

func (p *JobExecutor) owned(id string) (*Object, error) {
	value, err := p.call("get", id)
	if err != nil {
		return nil, err
	}
	job := obj(value)
	if job == nil || obj(job.Get("owner")).Get("userId") != p.user {
		return nil, fmt.Errorf("Tool job not found")
	}
	return job, nil
}
