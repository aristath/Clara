package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

type soulRuntime struct {
	ctx        context.Context
	cancel     context.CancelCauseFunc
	mu         sync.Mutex
	stopped    bool
	next       time.Time
	active     map[string]*soulRun
	workers    sync.WaitGroup
	stop, done chan struct{}
}

type soulRun struct {
	id     string
	cancel context.CancelFunc
}

func nextSoulRun(now time.Time) time.Time {
	year, month, day := now.Date()
	next := soulLocalTime(time.Date(year, month, day, 3, 0, 0, 0, time.UTC), now.Location())
	if !next.After(now) {
		// setDate retains the hour normalized by setHours through a DST gap.
		next = soulLocalTime(time.Date(year, month, day+1, next.Hour(), next.Minute(), next.Second(), next.Nanosecond(), time.UTC), now.Location())
	}
	return next
}

// Date.setHours chooses the first occurrence of a repeated wall hour and moves
// a missing hour forward through the DST gap. Go's Date leaves that choice
// unspecified, so resolve the two surrounding offsets explicitly.
func soulLocalTime(wall time.Time, location *time.Location) time.Time {
	year, month, day := wall.Date()
	_, before := time.Date(year, month, day-1, 12, 0, 0, 0, location).Zone()
	_, after := time.Date(year, month, day, 12, 0, 0, 0, location).Zone()
	first := wall.Add(-time.Duration(before) * time.Second).In(location)
	second := wall.Add(-time.Duration(after) * time.Second).In(location)
	valid := func(candidate time.Time) bool {
		y, m, d := candidate.Date()
		wy, wm, wd := wall.Date()
		return y == wy && m == wm && d == wd && candidate.Hour() == wall.Hour() && candidate.Minute() == wall.Minute() && candidate.Second() == wall.Second() && candidate.Nanosecond() == wall.Nanosecond()
	}
	if valid(second) && (!valid(first) || second.Before(first)) {
		return second
	}
	return first
}

func (h *Handler) StartSoul() {
	h.soulMu.Lock()
	defer h.soulMu.Unlock()
	if h.soul != nil || h.done.Err() != nil || h.executionClosing.Load() || h.servicesStopped.Load() {
		return
	}
	ctx, cancel := context.WithCancelCause(h.done)
	s := &soulRuntime{ctx: ctx, cancel: cancel, active: map[string]*soulRun{}, stop: make(chan struct{}), done: make(chan struct{})}
	h.soul = s
	go func() {
		defer close(s.done)
		for {
			if err := h.soulTick(s, time.Now()); err != nil && ctx.Err() == nil {
				log.Printf("SOUL runtime retained for recovery: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-s.stop:
				return
			case <-time.After(time.Second):
			}
		}
	}()
}

func (h *Handler) stopSoul(detach bool) *soulRuntime {
	h.soulRequestMu.Lock()
	h.soulMu.Lock()
	s := h.soul
	if s != nil {
		s.mu.Lock()
		if !s.stopped {
			s.stopped = true
			close(s.stop)
		}
		if detach {
			s.cancel(conversations.ErrJobDetached)
		}
		s.mu.Unlock()
	}
	h.soulMu.Unlock()
	h.soulRequestMu.Unlock()
	if s == nil {
		return nil
	}
	<-s.done
	if !detach {
		// The batch snapshot and queued operator frames are accepted work too.
		// Admit no new cycle, but attach every retained child before draining.
		for s.ctx.Err() == nil {
			err := h.soulTick(s, time.Now())
			s.workers.Wait()
			frames, readErr := h.soulFrames(s.ctx)
			pending := err != nil || readErr != nil
			for _, v := range frames {
				f := objectValue(v)
				pending = pending || f.Get("domain") == "soul-schedule" || f.Get("domain") == "soul-runtime" && f.Get("ready") != true
			}
			if !pending {
				break
			}
			if executionPause(s.ctx, time.Second, nil) != nil {
				break
			}
		}
	}
	if !detach {
		s.workers.Wait()
	}
	s.cancel(nil)
	h.soulMu.Lock()
	if h.soul == s {
		h.soul = nil
	}
	h.soulMu.Unlock()
	return s
}

func (h *Handler) soulFrames(ctx context.Context) ([]any, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	value, err := h.callback(ctx, "domainObservations", h.defaultUser, nil)
	if err != nil {
		return nil, err
	}
	active, ok := objectValue(value).Get("active").([]any)
	if !ok {
		return nil, errors.New("SOUL runtime observations are unavailable")
	}
	return active, nil
}

func (h *Handler) soulTick(s *soulRuntime, now time.Time) error {
	frames, err := h.soulFrames(s.ctx)
	if err != nil {
		return err
	}
	var schedule *j.Object
	for _, raw := range frames {
		frame := objectValue(raw)
		if frame.Get("domain") == "soul-schedule" {
			schedule = frame
		}
		if frame.Get("domain") == "soul-runtime" && frame.Get("ready") != true {
			h.launchSoul(s, frame)
		}
	}
	s.mu.Lock()
	if s.next.IsZero() {
		s.next = nextSoulRun(now)
	}
	next, stopped := s.next, s.stopped
	s.mu.Unlock()
	if schedule == nil && !stopped && !now.Before(next) {
		loaded := h.setting(h.defaultUser, "load-device", nil)
		if loaded.Has("error") {
			return errors.New(stringValue(loaded.Get("error")))
		}
		if objectValue(objectValue(loaded.Get("result")).Get("soulUpdate")).Get("enabled") != false {
			users, err := h.thinkingUsers(s.ctx)
			if err != nil {
				return err
			}
			batch, seen := []any{}, map[string]bool{}
			for _, user := range users {
				if !seen[user] {
					batch = append(batch, newSoulFrame(user, fmt.Sprintf("soul:%d:%s", next.UnixMilli(), user), "schedule", now))
					seen[user] = true
				}
			}
			if len(batch) > 0 {
				schedule = j.New("domain", "soul-schedule", "callId", "soul-schedule", "user", h.defaultUser, "admittedAt", float64(now.UnixMilli()), "batch", batch)
				if err := h.retainBackground(s.ctx, schedule); err != nil {
					return err
				}
			}
		}
		if schedule == nil {
			s.mu.Lock()
			s.next = nextSoulRun(now)
			s.mu.Unlock()
		}
	}
	if schedule != nil {
		complete := true
		for _, raw := range values(schedule.Get("batch")) {
			frame := objectValue(raw)
			for _, saved := range frames {
				if objectValue(saved).Get("callId") == frame.Get("callId") {
					frame = objectValue(saved)
					break
				}
			}
			if frame.Get("ready") != true {
				complete = false
				h.launchSoul(s, frame)
			}
		}
		if complete {
			if err := h.forgetPublicWrite(s.ctx, h.defaultUser, "soul-schedule"); err != nil {
				return err
			}
			s.mu.Lock()
			s.next = nextSoulRun(now)
			s.mu.Unlock()
			schedule = nil
		}
	}
	// Idle deadlines belong to this timer, not the accepted-operation inventory.
	// Only admitted batches and their undelivered results need retained frames.
	if schedule == nil {
		for _, raw := range frames {
			frame := objectValue(raw)
			if frame.Get("domain") == "soul-runtime" && frame.Get("trigger") == "schedule" && frame.Get("ready") == true {
				if err := h.forgetSoul(s.ctx, frame); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (h *Handler) forgetSoul(ctx context.Context, frame *j.Object) error {
	user, id := stringValue(frame.Get("user")), stringValue(frame.Get("callId"))
	if err := h.forgetPublicWrite(ctx, user, id); err != nil {
		return err
	}
	h.forgetRunActivity(user, id+":started")
	h.forgetRunActivity(user, id+":finished")
	for _, session := range values(frame.Get("sessions")) {
		h.forgetRunActivity(user, "soul-reaction:"+id+":"+stringValue(session))
	}
	return nil
}

func newSoulFrame(user, id, trigger string, now time.Time) *j.Object {
	return j.New("domain", "soul-runtime", "callId", id, "user", user, "trigger", trigger, "startedAt", float64(now.UnixMilli()), "steps", j.New())
}

func (h *Handler) launchSoul(s *soulRuntime, frame *j.Object) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, user := stringValue(frame.Get("callId")), stringValue(frame.Get("user"))
	if s.ctx.Err() != nil || s.active[user] != nil {
		return false
	}
	// The scheduler/operator keeps reading its observation snapshot after launch.
	// Only this worker may mutate its continuation while advancing the pipeline.
	frame = objectValue(j.Clone(frame))
	ctx, cancel := context.WithDeadline(s.ctx, time.UnixMilli(int64(contextNumber(frame.Get("startedAt")))).Add(time.Hour))
	if frame.Get("cancelled") == true {
		cancel()
	}
	s.active[user] = &soulRun{id: id, cancel: cancel}
	s.workers.Add(1)
	go func() {
		defer s.workers.Done()
		defer cancel()
		defer func() { s.mu.Lock(); delete(s.active, user); s.mu.Unlock() }()
		release := h.beginAgentWork("soul", id)
		defer release()
		warning := ""
		for s.ctx.Err() == nil {
			err := h.runSoul(ctx, frame)
			if err == nil {
				return
			}
			if err.Error() != warning {
				log.Printf("SOUL update %s retains its continuation: %v", user, err)
				warning = err.Error()
			}
			if executionPause(s.ctx, time.Second, nil) != nil {
				return
			}
		}
	}()
	return true
}

func (h *Handler) runSoul(ctx context.Context, frame *j.Object) error {
	user, id := stringValue(frame.Get("user")), stringValue(frame.Get("callId"))
	if frame.Get("outcome") == nil {
		if err := h.retainBackground(soulPublicationContext(ctx, h.done), frame); err != nil {
			return err
		}
		if frame.Get("kind") != "mark" {
			h.publishRunActivity(ctx, user, id+":started", j.New("type", "soul_update.started", "scope", "soul", "trigger", frame.Get("trigger"), "userId", user), true)
		}
		var result *j.Object
		var err error
		if frame.Get("kind") == "mark" {
			if frame.Get("review") == nil && ctx.Err() != nil {
				err = soulFailure{context.Cause(ctx)}
			}
			if frame.Get("review") == nil && err == nil {
				var review *j.Object
				review, err = h.soulReaction(ctx, user, "prepare-ack", j.New("rows", frame.Get("rows")))
				if err == nil {
					frame.Set("review", review)
					err = h.retainBackground(ctx, frame)
				}
			}
			if err == nil {
				review := objectValue(frame.Get("review"))
				var ack *j.Object
				ack, err = h.soulReaction(soulPublicationContext(ctx, h.done), user, "ack", j.New("observed", objectValue(review.Get("value")).Get("observed"), "guard", review.Get("guard"), "callId", id))
				if err == nil {
					result = objectValue(ack.Get("value"))
				}
			}
		} else {
			result, err = h.soulPipeline(ctx, frame)
		}
		if err != nil {
			var terminal soulFailure
			if errors.Is(err, conversations.ErrJobDetached) || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				return conversations.ErrJobDetached
			}
			if !errors.As(err, &terminal) && (ctx.Err() == nil || frame.Get("decision") != nil || frame.Get("publication") != nil || frame.Get("kind") == "mark" && frame.Get("review") != nil) {
				return err
			}
			frame.Set("outcome", j.New("error", err.Error()))
		} else {
			frame.Set("outcome", j.New("result", result))
		}
	}
	// Publication/ACK recovery uses the owner lifetime even when the model's
	// deadline expires. Completed results remain useful and must still settle.
	publication := soulPublicationContext(ctx, h.done)
	if err := h.retainBackground(publication, frame); err != nil {
		return err
	}
	x, err := h.chatExecutionOwner(publication, user, j.New())
	if err != nil {
		return err
	}
	for _, step := range objectValue(frame.Get("steps")).Keys() {
		entry := objectValue(objectValue(frame.Get("steps")).Get(step))
		if entry.Get("magi") == true {
			if objectValue(frame.Get("outcome")).Has("error") && !entry.Has("text") {
				x.directInvocation(user, soulWorkflow(frame, step, "cancel-invoke"))
			}
			reply := x.directInvocation(user, soulWorkflow(frame, step, "ack-invoke"))
			if reply.Has("error") {
				return errors.New(stringValue(reply.Get("error")))
			}
		} else {
			// A replaced physical lifetime cannot be addressed or acknowledged
			// through its replacement. Keep the uncertainty as a failed review;
			// never start the old model request on another host.
			if host := stringValue(entry.Get("host")); host != "" && host != x.node {
				continue
			}
			if objectValue(frame.Get("outcome")).Has("error") && !entry.Has("text") {
				cancelled, cancel := context.WithCancel(publication)
				cancel()
				_, err := x.waitProvider(cancelled, soulJob(frame, step), "tool-effect", nil)
				if errors.Is(err, conversations.ErrJobDetached) {
					return err
				}
			}
			if err := x.acknowledgeProviders(publication, soulJob(frame, step)); err != nil {
				return err
			}
		}
	}
	outcome := objectValue(frame.Get("outcome"))
	event := j.New("type", "soul_update.finished", "scope", "soul", "trigger", frame.Get("trigger"), "userId", user).Merge(objectValue(outcome.Get("result")))
	if outcome.Has("error") {
		event.Merge(j.New("type", "soul_update.error", "error", outcome.Get("error")))
	}
	if frame.Get("kind") != "mark" {
		h.publishRunActivity(publication, user, id+":finished", event, true)
	}
	// Once every effect is acknowledged, only delivery metadata and the final
	// result are needed. Do not retain prompts, credentials or identity copies
	// merely because an operator has not received its reply yet.
	sessions, seen := values(frame.Get("sessions")), map[string]bool{}
	for _, value := range sessions {
		seen[stringValue(value)] = true
	}
	for _, raw := range values(objectValue(objectValue(frame.Get("review")).Get("value")).Get("observed")) {
		session := stringValue(objectValue(raw).Get("session_id"))
		if !seen[session] {
			sessions = append(sessions, session)
			seen[session] = true
		}
	}
	frame.Set("sessions", sessions)
	for _, field := range []string{"steps", "settings", "original", "view", "review", "publication", "published", "decision", "rows", "workspace"} {
		frame.Del(field)
	}
	frame.Set("ready", true)
	return h.retainBackground(publication, frame)
}

func soulPublicationContext(ctx, owner context.Context) context.Context {
	if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
		return ctx
	}
	return owner
}

// The operator endpoint is private Unix transport only. Commands never open a
// second store or fall back to offline execution after an uncertain request.
func (h *Handler) soulCall(ctx context.Context, input *j.Object) *j.Object {
	h.soulRequestMu.Lock()
	defer h.soulRequestMu.Unlock()
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	command := stringValue(input.Get("command"))
	if command == "count" || command == "list" {
		reply, err := h.soulReaction(ctx, user, command, input)
		return fileReply(reply.Get("value"), err)
	}
	frames, err := h.soulFrames(ctx)
	if err != nil {
		return fileReply(nil, err)
	}
	if command == "inspect" {
		result := []any{}
		for _, v := range frames {
			f := objectValue(v)
			if f.Get("domain") == "soul-schedule" {
				result = append(result, j.New("domain", "soul-schedule", "admittedAt", f.Get("admittedAt")))
				continue
			}
			if f.Get("domain") == "soul-runtime" && f.Get("user") == user {
				result = append(result, j.New("domain", "soul-runtime", "callId", f.Get("callId"), "trigger", f.Get("trigger"), "kind", f.Get("kind"), "startedAt", f.Get("startedAt"), "ready", f.Get("ready") == true, "cancelled", f.Get("cancelled") == true, "status", objectValue(objectValue(f.Get("outcome")).Get("result")).Get("status"), "failed", objectValue(f.Get("outcome")).Has("error")))
			}
		}
		h.soulMu.Lock()
		s := h.soul
		h.soulMu.Unlock()
		running := false
		var next any
		if s != nil {
			s.mu.Lock()
			running = !s.stopped && s.ctx.Err() == nil
			if !s.next.IsZero() {
				next = float64(s.next.UnixMilli())
			}
			s.mu.Unlock()
		}
		return j.New("result", j.New("running", running, "timeZone", time.Local.String(), "next", next, "work", result))
	}
	id := stringValue(input.Get("callId"))
	if id != "" {
		id = "soul-manual:" + user + ":" + id
	}
	var frame *j.Object
	for _, v := range frames {
		f := objectValue(v)
		if f.Get("domain") == "soul-runtime" && f.Get("callId") == id {
			frame = f
			break
		}
	}
	if frame != nil && frame.Get("user") != user {
		return j.New("error", "SOUL update belongs to its original profile")
	}
	if command == "start" || command == "mark" {
		if id == "" {
			return j.New("error", "A stable SOUL update identity is required")
		}
		if frame == nil {
			if h.executionDraining.Load() {
				return j.New("error", "SOUL admission is stopped", "retryable", true)
			}
			h.soulMu.Lock()
			s := h.soul
			h.soulMu.Unlock()
			if s == nil {
				return j.New("error", "SOUL runtime is stopped", "retryable", true)
			}
			s.mu.Lock()
			stopped := s.stopped
			s.mu.Unlock()
			if stopped {
				return j.New("error", "SOUL admission is stopped", "retryable", true)
			}
			frame = newSoulFrame(user, id, "manual", time.Now())
			if command == "mark" {
				frame.Merge(j.New("kind", "mark", "rows", input.Get("rows")))
			}
			if err := h.retainBackground(ctx, frame); err != nil {
				return fileReply(nil, err)
			}
		}
		h.soulMu.Lock()
		s := h.soul
		h.soulMu.Unlock()
		if s == nil {
			return j.New("error", "SOUL runtime is stopped", "retryable", true)
		}
		if frame.Get("ready") != true {
			h.launchSoul(s, frame)
		}
	} else if frame == nil {
		return j.New("error", "SOUL update is unavailable; retain its original invocation ID before retrying")
	}
	if command == "ack" {
		if frame.Get("ready") != true {
			return j.New("error", "SOUL update has not settled")
		}
		return fileReply(true, h.forgetSoul(ctx, frame))
	}
	if command == "cancel" {
		if _, err := h.callback(ctx, "domainObservations", user, j.New("cancelSoul", id, "ackOnly", true)); err != nil {
			return fileReply(nil, err)
		}
		h.soulMu.Lock()
		s := h.soul
		h.soulMu.Unlock()
		if s != nil {
			s.mu.Lock()
			if run := s.active[user]; run != nil && run.id == id {
				run.cancel()
			}
			s.mu.Unlock()
		}
	}
	return j.New("result", frame.Get("outcome"), "ready", frame.Get("ready") == true, "callId", input.Get("callId"))
}
