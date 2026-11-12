package conversations

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	j "github.com/aristath/go-storage/jsonvalue"
)

// LiveRuns owns the volatile part of a chat run. Durable message transitions use
// the application's existing Owner; there is no second chat writer or journal.
// Retain hands Go-authored observations to the surviving application host before
// an accepted operation is acknowledged. Changed wakes existing chat consumers.
type LiveRunEffects struct {
	Retain  func(context.Context, *Object) error
	Changed func(user, session, publicationID string)
}

type LiveRuns struct {
	mu         sync.Mutex
	admission  sync.Mutex
	owner      *Owner
	effects    LiveRunEffects
	runs       map[string]*liveRun
	closed     bool
	detached   bool
	order      uint64
	active     map[string]*liveRun
	ephemeral  map[string]*Object
	host       string
	recovery   map[string]*directoryRecovery
	recoveryMu sync.Mutex
}

type directoryRecovery struct {
	sync.Mutex
	id  string
	now float64
	ids []any
}

type liveRun struct {
	mu          sync.Mutex
	state       *Object
	observed    *Object
	ready       bool
	listeners   map[chan struct{}]struct{}
	timer       *time.Timer
	version     uint64
	reconcile   bool
	readUpdated bool
	order       float64
}

func NewLiveRuns(owner *Owner, effects LiveRunEffects) *LiveRuns {
	return &LiveRuns{owner: owner, effects: effects, runs: map[string]*liveRun{}, active: map[string]*liveRun{}, ephemeral: map[string]*Object{}}
}

type RunAdmissionError struct{}

func (*RunAdmissionError) Error() string { return "Chat run already in progress" }

func liveRunKey(user, id string) string { return user + ":" + id }
func liveNow(q *Object) float64 {
	if value := j.Number(q.Get("now")); followUpFinite(value) {
		return num(value)
	}
	return float64(time.Now().UnixMilli())
}

// Snapshot returns an isolated observation of one exact user/run identity.
// A missing run is nil, never a different run from the same conversation.
func (h *LiveRuns) Snapshot(user, id string) (*Object, error) {
	r := h.find(user, id)
	if r == nil {
		return nil, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.state.Get("retired") == true {
		return nil, nil
	}
	if r.observed == nil {
		return nil, JobStorageUnavailable("Chat run is awaiting its retained observation")
	}
	return obj(clone(r.observed)), nil
}

func ephemeralRecord(state *Object) *Object {
	updatedAt := state.Get("updatedAt")
	if state.Get("status") == "running" {
		updatedAt = state.Get("createdAt")
	}
	return New("id", state.Get("id"), "kind", "chat", "title", "Ephemeral chat", "refId", nil,
		"status", state.Get("status"), "summary", nil, "error", state.Get("error"), "createdAt", state.Get("createdAt"), "updatedAt", updatedAt, "sequenceId", state.Get("createdAt"))
}

// Replay buffers expire; the much smaller transient run history has the same
// process lifetime as its predecessor and remains available to exact-ID reads.
func (h *LiveRuns) EphemeralRecord(user, id string) (*Object, error) {
	if r := h.find(user, id); r != nil {
		r.mu.Lock()
		if r.observed == nil {
			r.mu.Unlock()
			return nil, JobStorageUnavailable("Chat run is awaiting its retained observation")
		}
		if r.state.Get("retired") != true && r.observed.Get("sessionId") == "" {
			record := ephemeralRecord(r.observed)
			r.mu.Unlock()
			return record, nil
		}
		r.mu.Unlock()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return obj(clone(h.ephemeral[liveRunKey(user, id)])), nil
}

// NextEvent reads one committed event without copying the run's replay history.
func (h *LiveRuns) NextEvent(user, id string, after int) (*Object, bool, error) {
	r := h.find(user, id)
	if r == nil {
		return nil, true, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.state.Get("retired") == true {
		return nil, true, nil
	}
	if r.observed == nil {
		return nil, false, JobStorageUnavailable("Chat run is awaiting its retained observation")
	}
	events := arr(r.observed.Get("streamEvents"))
	if index := max(0, after+1); index < len(events) {
		return obj(clone(events[index])), false, nil
	}
	return nil, r.observed.Get("status") != "running", nil
}

func (h *LiveRuns) find(user, id string) *liveRun {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.runs[liveRunKey(user, id)]
}

// Running takes no run lock while holding the registry lock. A slow write in
// one conversation cannot prevent another conversation from registering.
func (h *LiveRuns) Running(user string) ([]any, error) {
	states, err := h.States(user)
	if err != nil {
		return nil, err
	}
	result := []any{}
	for _, state := range states {
		if obj(state).Get("status") == "running" {
			result = append(result, state)
		}
	}
	return result, nil
}

func (h *LiveRuns) States(user string) ([]any, error) {
	h.mu.Lock()
	runs := make([]*liveRun, 0, len(h.runs))
	for key, r := range h.runs {
		if user == "" || strings.HasPrefix(key, user+":") {
			runs = append(runs, r)
		}
	}
	h.mu.Unlock()
	result := []any{}
	for _, r := range runs {
		r.mu.Lock()
		if r.state.Get("retired") == true {
			r.mu.Unlock()
			continue
		}
		if r.observed == nil {
			r.mu.Unlock()
			return nil, JobStorageUnavailable("Chat run registration is awaiting recovery")
		}
		if user == "" || r.observed.Get("userId") == user {
			result = append(result, clone(r.observed))
		}
		r.mu.Unlock()
	}
	return result, nil
}

func (h *LiveRuns) Lookup(user, session, id string) (*Object, error) {
	if id != "" {
		state, err := h.Snapshot(user, id)
		if err != nil || state == nil {
			return state, err
		}
		if session != "" && state.Get("sessionId") != session {
			return nil, nil
		}
		return state, nil
	}
	h.mu.Lock()
	r := h.active[liveRunKey(user, session)]
	h.mu.Unlock()
	if r == nil || session == "" {
		return nil, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.observed == nil {
		return nil, JobStorageUnavailable("Chat run registration is awaiting recovery")
	}
	if r.observed.Get("status") != "running" {
		return nil, nil
	}
	return obj(clone(r.observed)), nil
}

// Recover a canonical registration lost before its first retained observation.
// Admission cannot create a new live owner between this check and the recovery.
func (h *LiveRuns) RecoverSession(user, directory, session string) (*Object, error) {
	h.admission.Lock()
	defer h.admission.Unlock()
	state, err := h.Lookup(user, session, "")
	if err != nil || state != nil {
		return New("changed", []any{}), err
	}
	result, err := h.ownerQuery(New("op", "autonomy", "action", "chatRun", "command", "recover", "userId", user,
		"directory", directory, "sessionIds", []any{session}, "liveRunIds", []any{}, "now", float64(time.Now().UnixMilli())))
	if err == nil && len(arr(result.Get("diagnostics"))) > 0 {
		err = JobStorageUnavailable(str(obj(arr(result.Get("diagnostics"))[0]).Get("error")))
	}
	return result, err
}

// Recover startup records under the same admission lock as new runs. A source
// outage retains the original recovery time; damaged records alone retry later.
func (h *LiveRuns) RecoverDirectory(user, directory string, publish func(*Object) (*Object, error)) (*Object, error) {
	h.recoveryMu.Lock()
	if h.recovery == nil {
		h.recovery = map[string]*directoryRecovery{}
	}
	plan := h.recovery[directory]
	if plan == nil {
		plan = &directoryRecovery{id: rand.Text(), now: float64(time.Now().UnixMilli())}
		h.recovery[directory] = plan
	}
	h.recoveryMu.Unlock()
	plan.Lock()
	defer plan.Unlock()
	if plan.ids != nil && len(plan.ids) == 0 {
		return New("changed", []any{}, "diagnostics", []any{}), nil
	}
	q := New("op", "autonomy", "action", "chatRun", "command", "recover", "userId", user,
		"directory", directory, "now", plan.now, "recoveryId", plan.id)
	if plan.ids != nil {
		q.Set("sessionIds", plan.ids)
		q.Set("recovering", true)
	}
	if publish == nil {
		publish = func(q *Object) (*Object, error) { return h.RecoverOrphans(user, q) }
	}
	result, err := publish(q)
	if err != nil {
		return nil, err
	}
	plan.ids = []any{}
	for _, row := range arr(result.Get("diagnostics")) {
		plan.ids = append(plan.ids, obj(row).Get("id"))
	}
	return result, nil
}

// A retained startup intent must re-read live registrations after replacement.
// Never reuse an earlier process's empty active list to recover newer work.
func (h *LiveRuns) RecoverOrphans(user string, q *Object) (*Object, error) {
	h.admission.Lock()
	defer h.admission.Unlock()
	runs, err := h.Running(user)
	if err != nil {
		return nil, err
	}
	ids := []any{}
	for _, run := range runs {
		ids = append(ids, obj(run).Get("id"))
	}
	return h.ownerQuery(q.Copy().Merge(New("op", "autonomy", "action", "chatRun", "command", "recover", "liveRunIds", ids)))
}

// Watch atomically attaches an observer and captures the replay boundary. Wake
// notifications coalesce; events stay in state until the run's normal expiry.
// Disconnecting an observer never cancels execution.
func (h *LiveRuns) Watch(user, id string) (*Object, <-chan struct{}, func(), error) {
	r := h.find(user, id)
	if r == nil {
		return nil, nil, func() {}, nil
	}
	r.mu.Lock()
	if r.state.Get("retired") == true {
		r.mu.Unlock()
		return nil, nil, func() {}, nil
	}
	defer r.mu.Unlock()
	if r.observed == nil {
		return nil, nil, func() {}, JobStorageUnavailable("Chat run is awaiting its retained observation")
	}
	wake := make(chan struct{}, 1)
	r.listeners[wake] = struct{}{}
	return obj(clone(r.observed)), wake, func() {
		r.mu.Lock()
		delete(r.listeners, wake)
		r.mu.Unlock()
	}, nil
}

func (r *liveRun) wake() {
	for listener := range r.listeners {
		select {
		case listener <- struct{}{}:
		default:
		}
	}
}

// Restore is called before opening the native endpoints after a Go-only restart.
// Observations contain native receipts as well as unflushed accepted output.
func (h *LiveRuns) Restore(state *Object) {
	if state == nil {
		return
	}
	key := liveRunKey(str(state.Get("userId")), str(state.Get("id")))
	h.mu.Lock()
	if state.Get("retired") == true {
		if record := obj(state.Get("record")); record != nil {
			h.ephemeral[key] = obj(clone(record))
		}
		h.mu.Unlock()
		return
	}
	if host := str(state.Get("executionHost")); host != "" && num(state.Get("registration")) >= float64(h.order) {
		h.host = host
	}
	h.order = max(h.order, uint64(num(state.Get("registration"))))
	r := h.runs[key]
	if r == nil {
		r = &liveRun{listeners: map[chan struct{}]struct{}{}, order: num(state.Get("registration"))}
		h.runs[key] = r
	}
	h.mu.Unlock()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.ready && r.version >= uint64(num(state.Get("version"))) {
		return
	}
	r.state, r.observed, r.ready = obj(clone(state)), obj(clone(state)), true
	r.version = uint64(num(state.Get("version")))
	if state.Get("status") == "running" && str(state.Get("sessionId")) != "" {
		h.mu.Lock()
		key := liveRunKey(str(state.Get("userId")), str(state.Get("sessionId")))
		if previous := h.active[key]; previous == nil || previous.order <= r.order {
			h.active[key] = r
		}
		h.mu.Unlock()
	}
	r.reconcile = len(arr(state.Get("pendingMessageEvents"))) > 0
	if len(arr(r.state.Get("pendingMessageEvents"))) > 0 || r.state.Has("finishing") {
		h.schedule(r, 50*time.Millisecond)
	}
}

func (h *LiveRuns) Cleanup(ctx context.Context, now float64) ([]any, error) {
	h.mu.Lock()
	runs := make(map[string]*liveRun, len(h.runs))
	for key, run := range h.runs {
		runs[key] = run
	}
	h.mu.Unlock()
	retired := []any{}
	for key, r := range runs {
		r.mu.Lock()
		if r.observed == nil || r.observed.Get("status") == "running" || num(r.observed.Get("updatedAt")) >= now-10*60*1000 {
			r.mu.Unlock()
			continue
		}
		r.stopTimer()
		r.version++
		state := New("userId", r.state.Get("userId"), "id", r.state.Get("id"), "version", float64(r.version), "retired", true)
		if r.state.Get("sessionId") == "" {
			state.Set("record", ephemeralRecord(r.observed))
		}
		r.mu.Unlock()
		if h.effects.Retain != nil {
			if err := h.effects.Retain(ctx, state); err != nil {
				return retired, JobStorageUnavailable(err.Error())
			}
		}
		r.mu.Lock()
		if r.version != uint64(num(state.Get("version"))) {
			r.mu.Unlock()
			continue
		}
		r.state.Set("retired", true)
		h.mu.Lock()
		if h.runs[key] == r {
			delete(h.runs, key)
			if record := obj(state.Get("record")); record != nil {
				h.ephemeral[key] = obj(clone(record))
			}
		}
		h.mu.Unlock()
		r.mu.Unlock()
		retired = append(retired, state)
	}
	return retired, nil
}

// Detach is a Go-owner replacement, not a cancellation of the surviving model
// request. Full application shutdown first closes admission and cancels runs.
func (h *LiveRuns) Detach() {
	h.mu.Lock()
	h.closed = true
	h.detached = true
	runs := make([]*liveRun, 0, len(h.runs))
	for _, r := range h.runs {
		runs = append(runs, r)
	}
	h.mu.Unlock()
	for _, r := range runs {
		r.mu.Lock()
		r.stopTimer()
		r.mu.Unlock()
	}
}

// BindHost follows the actual model owner's lifetime. A replacement without
// surviving model handles settles retained output before admitting new work.
func (h *LiveRuns) BindHost(ctx context.Context, host string) error {
	return h.BindHostRetaining(ctx, host, nil)
}

// BindHostRetaining adopts only the exact runs whose native caller retained
// their original invocation and physical handles. Other replaced runs settle
// as interrupted, preserving the ordinary foreground restart behavior.
func (h *LiveRuns) BindHostRetaining(ctx context.Context, host string, retained []*Object) error {
	h.admission.Lock()
	defer h.admission.Unlock()
	h.mu.Lock()
	changed := h.host != host
	if !changed {
		h.mu.Unlock()
		return nil
	}
	h.host, h.closed = host, false
	runs := make([]*liveRun, 0, len(h.runs))
	for _, run := range h.runs {
		runs = append(runs, run)
	}
	h.mu.Unlock()
	var failures []error
	for _, r := range runs {
		r.mu.Lock()
		s := r.state
		if s.Get("status") != "running" || s.Get("executionHost") == host {
			r.mu.Unlock()
			continue
		}
		adopt := false
		for _, original := range retained {
			adopt = adopt || original.Get("userId") == s.Get("userId") && original.Get("id") == s.Get("id") && original.Get("sessionId") == s.Get("sessionId") && original.Get("directory") == s.Get("directory")
		}
		if str(s.Get("executionHost")) == "" || adopt {
			s.Set("executionHost", host)
		} else {
			s.Set("aborted", true)
			if _, err := h.finish(r, New("status", "interrupted", "error", "Chat execution was interrupted by application restart")); err != nil {
				failures = append(failures, err)
				r.mu.Unlock()
				continue
			}
		}
		if _, err := h.publish(ctx, r); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

// Admission and explicit cancellation share a boundary. Canonical failure-event
// validation receives these native facts before taking the conversation writer;
// it never calls back into a run while holding that writer lock.
func (h *LiveRuns) cancellationFacts(user string) []any {
	h.mu.Lock()
	runs := []*liveRun{}
	facts := []any{}
	for key, record := range h.ephemeral {
		if strings.HasPrefix(key, user+":") {
			facts = append(facts, New("id", record.Get("id"), "userId", user, "status", record.Get("status"), "aborted", false, "shutdown", false))
		}
	}
	for _, run := range h.runs {
		runs = append(runs, run)
	}
	h.mu.Unlock()
	for _, run := range runs {
		run.mu.Lock()
		s := run.state
		if s.Get("userId") == user {
			status := s.Get("status")
			if s.Get("historyCleared") == true || obj(s.Get("finishing")).Get("status") == "cancelled" {
				status = "cancelled"
			}
			facts = append(facts, New("id", s.Get("id"), "userId", user, "status", status, "aborted", s.Get("aborted") == true, "shutdown", s.Get("shutdown") == true))
		}
		run.mu.Unlock()
	}
	return facts
}

func (h *LiveRuns) Call(ctx context.Context, q *Object) *Object {
	user, id, command := str(q.Get("userId")), str(q.Get("id")), str(q.Get("command"))
	if command == "create" || command == "abort" || command == "history-cleared" || command == "finish" && q.Get("status") == "cancelled" {
		h.admission.Lock()
		defer h.admission.Unlock()
	}
	if command == "create" && len(arr(q.Get("toolFailureIds"))) > 0 {
		q = q.Copy()
		q.Set("liveRuns", h.cancellationFacts(user))
	}
	if command == "cleanup" {
		retired, err := h.Cleanup(ctx, liveNow(q))
		if err != nil {
			return liveError(err).Merge(New("value", retired))
		}
		return New("value", retired)
	}
	if command == "running" {
		runs, err := h.Running(user)
		if err != nil {
			return liveError(err)
		}
		return New("value", runs)
	}
	if command == "states" {
		states, err := h.States(user)
		if err != nil {
			return liveError(err)
		}
		return New("value", states)
	}
	if command == "lookup" {
		state, err := h.Lookup(user, str(q.Get("sessionId")), id)
		if err != nil {
			return liveError(err)
		}
		return New("value", state)
	}
	if command == "stop-admission" || command == "start-admission" {
		h.mu.Lock()
		defer h.mu.Unlock()
		if command == "start-admission" && h.detached {
			return liveError(ErrJobDetached)
		}
		h.closed = command == "stop-admission"
		return New("value", true)
	}
	if id == "" && command == "create" {
		var err error
		id, err = jobUUID()
		if err != nil {
			return liveError(err)
		}
	}
	h.mu.Lock()
	if host := str(q.Get("executionHost")); host != "" && h.host != host {
		h.mu.Unlock()
		return New("error", "Chat execution lifetime changed; reconnect to the current application")
	}
	r := h.runs[liveRunKey(user, id)]
	if command == "create" && r == nil && !h.closed {
		session := str(q.Get("sessionId"))
		if session != "" && h.active[liveRunKey(user, session)] != nil {
			h.mu.Unlock()
			return liveError(&RunAdmissionError{})
		}
		h.order++
		now := liveNow(q)
		r = &liveRun{listeners: map[chan struct{}]struct{}{}, state: New("id", id, "userId", user,
			"sessionId", str(q.Get("sessionId")), "directory", str(q.Get("directory")),
			"executionHost", h.host,
			"assistantMessageId", 0, "rootAssistantMessageId", 0, "assistantMessageCreatedAt", now,
			"createdAt", now, "updatedAt", now, "registration", float64(h.order), "status", "running", "phase", "preparing",
			"assistantContent", "", "streamEvents", []any{}, "messageEventStart", 0,
			"toolParts", []any{}, "pendingMessageEvents", []any{}, "steeringQueue", []any{},
			"steeringMessageIds", []any{}, "acceptingSteers", true, "receipts", New())}
		h.runs[liveRunKey(user, id)] = r
		r.order = float64(h.order)
		if session != "" {
			h.active[liveRunKey(user, session)] = r
		}
	}
	closed := h.closed
	h.mu.Unlock()
	if r == nil {
		if command == "steer" && q.Has("requestId") {
			value, err := h.steerReceipt(q, nil)
			if err != nil {
				return liveError(err)
			}
			return New("value", value)
		}
		if command == "create" && closed {
			return New("error", "Clara is shutting down")
		}
		return New("value", nil, "run", nil)
	}
	r.mu.Lock()
	if r.state.Get("retired") == true {
		r.mu.Unlock()
		return New("value", nil, "run", nil)
	}
	if command == "get" {
		defer r.mu.Unlock()
		if r.observed == nil {
			return liveError(JobStorageUnavailable("Chat run is awaiting its retained observation"))
		}
		return New("value", clone(r.observed))
	}
	for _, ack := range arr(q.Get("ack")) {
		obj(r.state.Get("receipts")).Del(str(ack))
	}
	callID := str(q.Get("callId"))
	if receipt := obj(r.state.Get("receipts")).Get(callID); callID != "" && receipt != nil {
		value := clone(obj(receipt).Get("value"))
		state, err := h.publish(ctx, r)
		if err != nil {
			return liveError(err)
		}
		return New("value", value, "run", state)
	}
	before := obj(clone(r.state))
	value, err := h.command(ctx, r, q)
	if err != nil {
		// A caller retains this exact request until it is acknowledged. Roll
		// back its volatile edits so replay cannot append accepted text twice.
		// A finishing intent is retained for the native recovery timer.
		if command != "finish" {
			r.state = before
		}
		var storage *JobStorageError
		if command == "create" && !r.ready && !errors.As(err, &storage) {
			h.mu.Lock()
			delete(h.runs, liveRunKey(user, id))
			if key := liveRunKey(user, str(q.Get("sessionId"))); h.active[key] == r {
				delete(h.active, key)
			}
			h.mu.Unlock()
		}
		r.mu.Unlock()
		return liveError(err)
	}
	if callID != "" {
		r.state.Ensure("receipts").Set(callID, New("value", value))
	}
	state, err := h.publish(ctx, r)
	if err != nil {
		return liveError(err)
	}
	return New("value", value, "run", state)
}

func liveError(err error) *Object {
	var storage *JobStorageError
	var admission *RunAdmissionError
	var request *ChatRequestError
	if errors.As(err, &request) {
		return New("error", err.Error(), "status", request.Status)
	}
	if errors.As(err, &admission) {
		return New("error", err.Error(), "code", "chat_run_busy", "status", 409)
	}
	return New("error", err.Error(), "storage", errors.As(err, &storage))
}

// publish releases the run lock before calling the retained-state endpoint. Its
// consumer may synchronously inspect another native snapshot while handling the
// observation. Only mirrored versions become visible to subscribers.
func (h *LiveRuns) publish(ctx context.Context, r *liveRun) (*Object, error) {
	r.version++
	r.state.Set("version", float64(r.version))
	state := obj(clone(r.state))
	readUpdated := r.readUpdated
	r.readUpdated = false
	r.mu.Unlock()
	if readUpdated && h.effects.Changed != nil {
		h.effects.Changed(str(state.Get("userId")), str(state.Get("sessionId")), str(state.Get("id"))+":read:"+string(Encode(state.Get("finalizedVersion"))))
	}
	if h.effects.Retain != nil {
		if err := h.effects.Retain(ctx, state); err != nil {
			r.mu.Lock()
			h.schedule(r, 250*time.Millisecond)
			r.mu.Unlock()
			return nil, JobStorageUnavailable(err.Error())
		}
	}
	r.mu.Lock()
	if r.state.Get("retired") == true {
		r.mu.Unlock()
		return state, nil
	}
	if r.observed == nil || num(state.Get("version")) > num(r.observed.Get("version")) {
		r.observed = obj(clone(state))
		if state.Get("status") != "running" {
			h.mu.Lock()
			key := liveRunKey(str(state.Get("userId")), str(state.Get("sessionId")))
			if h.active[key] == r {
				delete(h.active, key)
			}
			h.mu.Unlock()
		}
		r.wake()
	}
	r.mu.Unlock()
	return state, nil
}

func (h *LiveRuns) ownerQuery(q *Object) (*Object, error) {
	reply := h.owner.Call(q, nil)
	if !reply.Has("error") {
		reply = obj(reply.Get("value"))
	}
	if reply.Has("error") && reply.Get("retry") == true {
		q.Set("recovering", true)
		reply = h.owner.Call(q, nil)
		if !reply.Has("error") {
			reply = obj(reply.Get("value"))
		}
	}
	if reply.Has("error") {
		if status := int(num(reply.Get("status"))); status != 0 && reply.Get("code") != "chat_run_busy" {
			return nil, &ChatRequestError{Status: status, Message: str(reply.Get("error"))}
		}
		if reply.Get("code") == "chat_run_busy" {
			return nil, &RunAdmissionError{}
		}
		if reply.Get("storage") == true || reply.Get("retry") == true {
			return nil, JobStorageUnavailable(str(reply.Get("error")))
		}
		return nil, fmt.Errorf("%s", str(reply.Get("error")))
	}
	return obj(reply.Get("value")), nil
}

func (h *LiveRuns) transition(r *liveRun, command string, fields *Object) (*Object, error) {
	s := r.state
	result, err := h.ownerQuery(New("op", "autonomy", "action", "chatRun", "command", command,
		"directory", s.Get("directory"), "sessionId", s.Get("sessionId"), "userId", s.Get("userId"),
		"runId", s.Get("id"), "messageId", s.Get("assistantMessageId"),
		"messageCreatedAt", s.Get("assistantMessageCreatedAt"), "rootMessageId", s.Get("rootAssistantMessageId"),
		"contentHash", s.Get("durableContentHash"), "now", float64(time.Now().UnixMilli())).Merge(fields))
	if err != nil {
		return nil, err
	}
	s.Set("durableContentHash", result.Get("contentHash"))
	if command == "create" || result.Get("published") == true {
		s.Set("changedVersion", num(s.Get("changedVersion"))+1)
	}
	if result.Get("published") == true {
		s.Set("finalizedVersion", num(s.Get("finalizedVersion"))+1)
	}
	r.readUpdated = r.readUpdated || result.Get("readUpdated") == true
	return result, nil
}

func (r *liveRun) currentEvents() []any {
	events := arr(r.state.Get("streamEvents"))
	start := min(max(0, int(num(r.state.Get("messageEventStart")))), len(events))
	return append(append([]any{}, events[start:]...), arr(r.state.Get("pendingMessageEvents"))...)
}

func (r *liveRun) commit(events []any) {
	s := r.state
	stream, tools := arr(s.Get("streamEvents")), arr(s.Get("toolParts"))
	text := str(s.Get("assistantContent"))
	for _, value := range events {
		event := obj(value)
		switch event.Get("type") {
		case "text":
			text += str(event.Get("text"))
		case "tool_call", "tool_result":
			tools = append(tools, value)
		}
		stream = append(stream, value)
	}
	s.Set("streamEvents", stream)
	s.Set("toolParts", tools)
	s.Set("assistantContent", text)
	s.Set("updatedAt", float64(time.Now().UnixMilli()))
}

func (r *liveRun) stopTimer() {
	if r.timer != nil {
		r.timer.Stop()
		r.timer = nil
	}
}

func (h *LiveRuns) flush(r *liveRun) error {
	r.stopTimer()
	pending := arr(r.state.Get("pendingMessageEvents"))
	if len(pending) == 0 {
		return nil
	}
	if str(r.state.Get("sessionId")) != "" {
		if _, err := h.transition(r, "flush", New("events", r.currentEvents())); err != nil {
			h.schedule(r, 250*time.Millisecond)
			return err
		}
	}
	r.commit(pending)
	r.state.Set("pendingMessageEvents", []any{})
	return nil
}

func (h *LiveRuns) schedule(r *liveRun, delay time.Duration) {
	if r.timer != nil {
		return
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		r.mu.Lock()
		if r.timer != timer {
			r.mu.Unlock()
			return
		}
		r.timer = nil
		if r.state.Get("retired") == true {
			r.mu.Unlock()
			return
		}
		h.mu.Lock()
		closed := h.detached
		h.mu.Unlock()
		if closed {
			r.mu.Unlock()
			return
		}
		var err error
		if r.state.Has("finishing") {
			_, err = h.finish(r, obj(r.state.Get("finishing")))
		} else {
			err = h.flush(r)
		}
		if err != nil {
			h.schedule(r, 250*time.Millisecond)
			r.mu.Unlock()
			return
		}
		_, _ = h.publish(context.Background(), r)
	})
	r.timer = timer
}

func (h *LiveRuns) command(ctx context.Context, r *liveRun, q *Object) (any, error) {
	s, command := r.state, str(q.Get("command"))
	if command == "create" {
		if s.Get("sessionId") != str(q.Get("sessionId")) {
			return nil, fmt.Errorf("Chat run belongs to another conversation")
		}
		if !r.ready {
			if str(s.Get("sessionId")) != "" {
				row, err := h.transition(r, "create", New("now", s.Get("createdAt"), "requireIdleQueue", q.Get("requireIdleQueue"), "toolFailureIds", q.Get("toolFailureIds"), "liveRuns", q.Get("liveRuns"), "newThoughtMessageId", q.Get("newThoughtMessageId")))
				if err != nil {
					return nil, err
				}
				s.Set("assistantMessageId", row.Get("messageId"))
				s.Set("rootAssistantMessageId", row.Get("messageId"))
				s.Set("assistantMessageCreatedAt", row.Get("createdAt"))
			}
			r.ready = true
		}
		return true, nil
	}
	if !r.ready {
		return nil, JobStorageUnavailable("Chat run registration is awaiting recovery")
	}
	if command == "history-cleared" {
		s.Set("historyCleared", true)
		s.Set("acceptingSteers", false)
		s.Set("pendingMessageEvents", []any{})
		r.reconcile = false
		r.stopTimer()
		return true, nil
	}
	if r.reconcile {
		// A lost timer reply may have saved this batch without returning its
		// newer content hash. Reconcile it before appending another chunk.
		if err := h.flush(r); err != nil {
			return nil, err
		}
		r.reconcile = false
	}
	switch command {
	case "abort":
		if s.Get("status") != "running" {
			return false, nil
		}
		s.Set("aborted", true)
		if q.Get("shutdown") == true {
			s.Set("shutdown", true)
			s.Set("acceptingSteers", false)
		}
		return true, nil
	case "phase":
		s.Set("phase", q.Get("phase"))
		return true, nil
	case "stop-steering":
		s.Set("acceptingSteers", false)
		return true, nil
	case "steer":
		accepting := s.Get("status") == "running" && s.Get("acceptingSteers") == true && !s.Has("finishing")
		query := q.Copy().Merge(New("directory", s.Get("directory"), "sessionId", s.Get("sessionId")))
		if q.Has("requestId") {
			var runID any
			if accepting {
				runID = s.Get("id")
			}
			result, err := h.steerReceipt(query, runID)
			if err != nil {
				return nil, err
			}
			if accepting && result.Get("message") != nil {
				message := obj(result.Get("message"))
				r.enqueue(New("messageId", message.Get("id"), "createdAt", message.Get("createdAt"), "content", q.Get("content")))
				s.Set("changedVersion", num(s.Get("changedVersion"))+1)
			}
			return result, nil
		}
		if !accepting {
			if str(s.Get("sessionId")) != "" && s.Get("historyCleared") != true {
				result, err := h.ownerQuery(query.Merge(New("op", "autonomy", "action", "chatRun", "command", "steering",
					"runId", s.Get("id"), "requestId", liveSteerPrefix(str(s.Get("id")))+str(q.Get("callId")), "now", liveNow(q))))
				if err != nil {
					return nil, err
				}
				if messages := arr(result.Get("messages")); len(messages) > 0 {
					return New("messageId", obj(messages[0]).Get("messageId"), "queued", false), nil
				}
			}
			return nil, nil
		}
		result, err := h.ownerQuery(query.Merge(New("op", "autonomy", "action", "mutation", "command", "append",
			"role", "user", "requestId", liveSteerPrefix(str(s.Get("id")))+str(q.Get("callId")), "now", liveNow(q))))
		if err != nil {
			return nil, err
		}
		message := obj(result.Get("value"))
		if message == nil {
			return nil, nil
		}
		r.enqueue(New("messageId", message.Get("id"), "createdAt", message.Get("created_at"), "content", message.Get("content")))
		s.Set("changedVersion", num(s.Get("changedVersion"))+1)
		if len(arr(result.Get("finalized"))) > 0 {
			s.Set("finalizedVersion", num(s.Get("finalizedVersion"))+1)
		}
		r.readUpdated = r.readUpdated || len(arr(result.Get("readUpdated"))) > 0
		return New("messageId", message.Get("id"), "queued", true), nil
	case "enqueue":
		if s.Get("status") != "running" || s.Get("acceptingSteers") != true || s.Has("finishing") {
			return false, nil
		}
		r.enqueue(obj(q.Get("message")))
		return true, nil
	case "drain":
		if str(s.Get("sessionId")) != "" && s.Get("historyCleared") != true {
			result, err := h.ownerQuery(New("op", "autonomy", "action", "chatRun", "command", "steering",
				"directory", s.Get("directory"), "sessionId", s.Get("sessionId"), "userId", s.Get("userId"), "runId", s.Get("id"), "now", liveNow(q)))
			if err != nil {
				return nil, err
			}
			for _, value := range arr(result.Get("messages")) {
				r.enqueue(obj(value))
			}
		}
		messages := s.Get("steeringQueue")
		s.Set("steeringQueue", []any{})
		return messages, nil
	case "finish":
		return h.finish(r, q)
	}
	if s.Get("status") != "running" || s.Has("finishing") || s.Get("historyCleared") == true {
		return false, nil
	}
	switch command {
	case "text", "parts":
		pending := arr(s.Get("pendingMessageEvents"))
		if command == "text" {
			text := str(q.Get("text"))
			if text == "" {
				return true, nil
			}
			if len(pending) > 0 && obj(pending[len(pending)-1]).Get("type") == "text" {
				last := obj(pending[len(pending)-1])
				last.Set("text", str(last.Get("text"))+text)
			} else {
				pending = append(pending, New("type", "text", "text", text))
			}
		} else {
			pending = append(pending, arr(clone(q.Get("parts")))...)
		}
		s.Set("pendingMessageEvents", pending)
		length := 0
		for _, value := range pending {
			if obj(value).Get("type") == "text" {
				length += len(utf16.Encode([]rune(str(obj(value).Get("text")))))
			}
		}
		if command == "parts" || str(s.Get("sessionId")) == "" || length >= 512 {
			if err := h.flush(r); err != nil {
				return nil, err
			}
		} else {
			h.schedule(r, 50*time.Millisecond)
		}
		return true, nil
	case "begin":
		if err := h.flush(r); err != nil {
			return nil, err
		}
		return len(arr(s.Get("streamEvents"))), nil
	case "event":
		if err := h.flush(r); err != nil {
			return nil, err
		}
		r.commit([]any{clone(q.Get("event"))})
		return true, nil
	case "split":
		if str(s.Get("sessionId")) == "" {
			return nil, fmt.Errorf("Cannot split the assistant message of an ephemeral chat run")
		}
		row, err := h.transition(r, "split", New("events", r.currentEvents(), "now", liveNow(q)))
		if err != nil {
			return nil, err
		}
		r.stopTimer()
		if row.Get("published") == true {
			r.commit(arr(s.Get("pendingMessageEvents")))
		}
		s.Set("pendingMessageEvents", []any{})
		s.Set("assistantMessageId", row.Get("messageId"))
		s.Set("assistantMessageCreatedAt", row.Get("createdAt"))
		s.Set("assistantContent", "")
		s.Del("durableContentHash")
		s.Set("toolParts", []any{})
		s.Set("messageEventStart", len(arr(s.Get("streamEvents"))))
		s.Set("updatedAt", liveNow(q))
		return row.Get("messageId"), nil
	case "retry":
		return h.retry(r, q)
	}
	return nil, fmt.Errorf("Unknown live run command %q", command)
}

func liveSteerPrefix(id string) string { return "steer:" + string(Encode(id)) + ":" }

func (r *liveRun) enqueue(input *Object) {
	message := obj(clone(input))
	message.Set("messageId", j.Number(message.Get("messageId")))
	ids := arr(r.state.Get("steeringMessageIds"))
	for _, id := range ids {
		if j.DeepEqual(id, message.Get("messageId")) {
			return
		}
	}
	r.state.Set("steeringMessageIds", append(ids, message.Get("messageId")))
	r.state.Set("steeringQueue", append(arr(r.state.Get("steeringQueue")), message))
}

func (h *LiveRuns) steerReceipt(q *Object, runID any) (*Object, error) {
	query := q.Copy().Merge(New("op", "autonomy", "action", "queue", "command", "steer", "runId", runID, "now", liveNow(q)))
	query.Set("content", string(Encode(queueContent(q.Get("content")))))
	if !query.Has("options") {
		query.Set("options", "{}")
	}
	return h.ownerQuery(query)
}

func (h *LiveRuns) retry(r *liveRun, q *Object) (any, error) {
	s := r.state
	pending := []any{}
	for _, value := range arr(s.Get("pendingMessageEvents")) {
		if obj(value).Get("type") != "text" {
			pending = append(pending, value)
		}
	}
	s.Set("pendingMessageEvents", pending)
	events := arr(s.Get("streamEvents"))
	start := int(num(j.Number(q.Get("start"))))
	start = min(max(0, start), len(events))
	for _, value := range events[start:] {
		if obj(value).Get("type") == "text" {
			obj(value).Set("text", "")
		}
	}
	content := chatRunContent(r.currentEvents())
	if str(s.Get("sessionId")) != "" {
		row, err := h.transition(r, "retry", New("events", r.currentEvents()))
		if err != nil {
			return nil, err
		}
		content = obj(row.Get("content"))
	}
	r.stopTimer()
	r.commit(pending)
	s.Set("pendingMessageEvents", []any{})
	text := ""
	for _, value := range arr(content.Get("parts")) {
		if obj(value).Get("type") == "text" {
			text += str(obj(value).Get("text"))
		}
	}
	s.Set("assistantContent", text)
	for _, value := range events[start:] {
		if obj(value).Get("type") == "retry" {
			obj(value).Set("content", New("version", 1, "parts", []any{}))
		}
	}
	r.commit([]any{New("type", "retry", "attempt", q.Get("attempt"), "content", content)})
	return true, nil
}

func (h *LiveRuns) finish(r *liveRun, q *Object) (any, error) {
	s := r.state
	if s.Get("status") != "running" {
		return true, nil
	}
	r.stopTimer()
	if !s.Has("finishing") {
		s.Set("finishing", q.Copy().Merge(New("now", liveNow(q))))
	}
	q = obj(s.Get("finishing"))
	s.Set("acceptingSteers", false)
	status, message := q.Get("status"), q.Get("error")
	if s.Get("historyCleared") == true {
		status, message = "cancelled", nil
	}
	published := true
	if str(s.Get("sessionId")) != "" {
		row, err := h.transition(r, "finish", New("status", status, "error", message, "now", q.Get("now"), "events", r.currentEvents()))
		if err != nil {
			var storage *JobStorageError
			if errors.As(err, &storage) {
				h.schedule(r, 250*time.Millisecond)
				return nil, err
			}
			message, status = "Could not save the reply: "+err.Error(), "error"
			if row, failure := h.transition(r, "fail", New("error", message, "now", q.Get("now"))); failure == nil {
				status, message = row.Get("status"), row.Get("error")
			}
			r.commit([]any{New("type", "error", "error", message)})
			published = false
		} else {
			status, message, published = row.Get("status"), row.Get("error"), row.Get("published") == true
		}
	}
	if published {
		r.commit(arr(s.Get("pendingMessageEvents")))
	}
	s.Set("pendingMessageEvents", []any{})
	s.Set("status", status)
	s.Set("error", message)
	s.Set("updatedAt", q.Get("now"))
	s.Del("finishing")
	return true, nil
}
