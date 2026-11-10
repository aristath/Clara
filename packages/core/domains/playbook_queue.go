package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The supervisor uses the existing opaque continuation and canonical queue.
// There is one claimer; physical work and its receipts remain in the provider.
type nativePlaybookQueue struct {
	h          *Handler
	ctx        context.Context
	cancel     context.CancelCauseFunc
	work       context.Context
	stopWork   context.CancelCauseFunc
	done, wake chan struct{}
	mu         sync.Mutex
	started    bool
	pumping    bool
	pumpingAt  any
	lastError  any
	p          *playbookPump
}

func (h *Handler) StartPlaybooks() {
	if reply := h.playbookQueueCall(h.done, j.New("command", "start")); reply.Has("error") {
		log.Printf("Playbook supervisor will recover its original queue: %v", reply.Get("error"))
	}
}

func (h *Handler) executionParentsSettled() bool {
	runs, err := h.liveRuns.Running("")
	if err != nil || len(runs) != 0 || len(h.nativeAgentWork()) != 0 {
		return false
	}
	jobs, err := h.conversations.PendingJobHistory(nil)
	if err != nil || len(jobs) != 0 {
		return false
	}
	if h.executionProfiles != nil {
		h.executionMu.Lock()
		x := h.execution
		h.executionMu.Unlock()
		return x != nil && x.host.Idle()
	}
	return true
}

func (h *Handler) playbookWorkSettled(ctx context.Context) (bool, error) {
	value, err := h.runtimeRead(ctx, h.defaultUser, "listWorkItems")
	if err != nil {
		return false, err
	}
	items, available := value.([]any)
	if !available {
		return false, errors.New("Accepted playbook inventory remains unavailable")
	}
	for _, item := range items {
		if containsString([]string{"queued", "claimed", "running"}, stringValue(objectValue(item).Get("status"))) {
			return false, nil
		}
	}
	return true, nil
}

func (h *Handler) playbookQueueCall(ctx context.Context, input *j.Object) *j.Object {
	command := stringValue(input.Get("command"))
	if command == "resume-helper" {
		return h.resumeLegacyHelper(ctx, input)
	}
	drainHost := stringValue(input.Get("helperHost"))
	if command == "drain" {
		// Finish admissions already crossing the boundary before freezing new
		// public roots. Child callbacks keep using the live execution owner.
		h.executionAdmission.Lock()
		if drainHost != "" {
			if err := h.verifyLegacyHelper(ctx, drainHost, false); err != nil {
				h.executionAdmission.Unlock()
				return fileReply(nil, err)
			}
		}
		// A helper cannot turn an actual application shutdown into a reversible pause.
		if h.executionClosing.Load() || h.executionDraining.Load() && h.executionDrainHost == "" {
			drainHost = ""
		}
		h.executionDrainHost = drainHost
		h.executionDraining.Store(true)
		h.executionAdmission.Unlock()
	}
	h.playbookQueueMu.Lock()
	q := h.playbookQueue
	if (command == "start" || command == "drain") && q == nil {
		lifetime, cancel := context.WithCancelCause(h.done)
		work, stopWork := context.WithCancelCause(lifetime)
		q = &nativePlaybookQueue{h: h, ctx: lifetime, cancel: cancel, work: work, stopWork: stopWork, done: make(chan struct{}), wake: make(chan struct{}, 1)}
		h.playbookQueue = q
		go q.run()
	}
	h.playbookQueueMu.Unlock()
	if q == nil {
		if command != "read" && command != "stop" && command != "wake" {
			return j.New("error", "Unknown playbook queue operation")
		}
		return j.New("result", j.New("started", false, "starting", false, "pumping", false, "pumpingStartedAt", nil, "lastStartError", nil, "runningPlaybookIds", []any{}, "activePlaybookRuns", []any{}))
	}
	switch command {
	case "drain":
		select {
		case <-q.done:
			state := h.playbookQueueCall(ctx, j.New("command", "read"))
			if state.Has("error") {
				return state
			}
			settled, err := h.playbookWorkSettled(ctx)
			if err != nil {
				return fileReply(nil, err)
			}
			if !settled || !h.executionParentsSettled() || len(values(objectValue(state.Get("result")).Get("activePlaybookRuns"))) > 0 {
				return j.New("error", "Accepted playbooks need their stopped observer restored before draining")
			}
			return state
		default:
		}
		select {
		case q.wake <- struct{}{}:
		default:
		}
		for {
			h.executionAdmission.RLock()
			current := h.executionDraining.Load() && h.executionDrainHost == drainHost
			h.executionAdmission.RUnlock()
			if !current {
				return fileReply(nil, errors.New("Helper drain was superseded by its replacement"))
			}
			q.mu.Lock()
			idle := q.started && !q.pumping && q.lastError == nil
			q.mu.Unlock()
			if idle {
				// Accepted chats/tools can launch later playbooks. Their canonical
				// registrations, not just the currently idle claimer, own that work.
				idle = h.executionParentsSettled()
			}
			if idle {
				pending, err := h.callback(ctx, "domainObservations", h.defaultUser, nil)
				if err != nil {
					if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
						return fileReply(nil, err)
					}
					continue
				}
				frames, available := objectValue(pending).Get("active").([]any)
				idle = available
				for _, value := range frames {
					frame := objectValue(value)
					if frame.Get("toolInvocation") != nil && frame.Get("completed") == nil {
						idle = false
					}
					switch frame.Get("domain") {
					case "playbook-action":
						idle = false // Includes uncertain effects requiring repair.
					case "playbook-execution", "playbook-application":
						if frame.Get("completed") == nil && frame.Get("command") != "cancel" {
							idle = false
						}
					}
				}
				if idle {
					settled, err := h.playbookWorkSettled(ctx)
					idle = err == nil && settled
				}
				if idle {
					guards, err := h.callback(ctx, "playbookGuard", h.defaultUser, j.New("op", "list"))
					runs, available := objectValue(guards).Get("runs").([]any)
					idle = err == nil && available && len(runs) == 0
				}
				if idle {
					h.executionAdmission.Lock()
					if !h.executionDraining.Load() || h.executionDrainHost != drainHost {
						h.executionAdmission.Unlock()
						return fileReply(nil, errors.New("Helper drain was superseded by its replacement"))
					}
					settled, err := h.playbookWorkSettled(ctx)
					if err != nil || !settled || !h.executionParentsSettled() {
						h.executionAdmission.Unlock()
					} else {
						// Stop the claimer only after its accepted publication and child
						// work have settled. The hard stop then has no run to abort.
						result := h.playbookQueueCall(ctx, j.New("command", "stop"))
						h.executionAdmission.Unlock()
						return result
					}
				}
			}
			if err := executionPause(ctx, 25*time.Millisecond, nil); err != nil {
				return fileReply(nil, err)
			}
		}
	case "start", "wake":
		select {
		case q.wake <- struct{}{}:
		default:
		}
	case "stop":
		q.stopWork(conversations.ErrJobShutdown)
		select {
		case q.wake <- struct{}{}:
		default:
		}
		select {
		case <-q.done:
		case <-ctx.Done():
			return executionFailure(input, context.Cause(ctx))
		}
		h.stopPlaybookCleanup()
		if _, err := h.callback(ctx, "playbookCleanupReady", h.defaultUser, j.New("ready", false)); err != nil {
			return fileReply(nil, err)
		}
	case "read":
	default:
		return j.New("error", "Unknown playbook queue operation")
	}
	q.mu.Lock()
	state := j.New("started", q.started, "starting", !q.started && q.ctx.Err() == nil && q.work.Err() == nil,
		"pumping", q.pumping, "pumpingStartedAt", q.pumpingAt, "lastStartError", q.lastError)
	q.mu.Unlock()
	running, err := h.callback(ctx, "playbookRuntime", h.defaultUser, j.New("method", "listRunningWorkItems"))
	if err != nil {
		return fileReply(nil, err)
	}
	ids := []any{}
	for _, value := range values(running) {
		ids = append(ids, "playbook:"+stringValue(objectValue(value).Get("playbookId")))
	}
	sort.Slice(ids, func(i, k int) bool { return j.CompareUTF16(stringValue(ids[i]), stringValue(ids[k])) })
	guards, err := h.callback(ctx, "playbookGuard", h.defaultUser, j.New("op", "list"))
	if err != nil {
		return fileReply(nil, err)
	}
	return j.New("result", state.Merge(j.New("runningPlaybookIds", ids, "activePlaybookRuns", objectValue(guards).Get("runs"))))
}

func (h *Handler) detachPlaybookQueue(ctx context.Context) error {
	h.playbookQueueMu.Lock()
	q := h.playbookQueue
	h.playbookQueueMu.Unlock()
	if q != nil {
		q.cancel(conversations.ErrJobDetached)
		select {
		case <-q.done:
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	return nil
}

func (q *nativePlaybookQueue) run() {
	defer close(q.done)
	defer q.stopWork(nil)
	defer func() { q.mu.Lock(); q.started, q.pumping, q.pumpingAt = false, false, nil; q.mu.Unlock() }()
	for q.ctx.Err() == nil {
		err := q.pump()
		q.mu.Lock()
		q.pumping, q.pumpingAt = false, nil
		if err != nil {
			q.lastError = err.Error()
		} else {
			q.lastError = nil
		}
		q.mu.Unlock()
		if q.ctx.Err() != nil || q.work.Err() != nil && err == nil {
			return
		}
		if err != nil {
			log.Printf("Playbook queue retains its original work: %v", err)
		}
		timer := time.NewTimer(5 * time.Second)
		select {
		case <-q.ctx.Done():
			timer.Stop()
			return
		case <-q.wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (q *nativePlaybookQueue) restore() error {
	if err := q.h.restoreObservations(q.ctx); err != nil {
		return err
	}
	x, err := q.h.chatExecutionOwner(q.ctx, q.h.defaultUser, j.New())
	if err != nil {
		return err
	}
	var replaced *j.Object
	if q.p != nil {
		if q.p.x.node == x.node {
			q.p.x = x
			return nil
		}
		switch q.p.frame.Get("phase") {
		case "execute", "owner-lost", "finish", "release":
			// Never restart an accepted VM when its physical owner disappeared.
			// Keep confirmed terminal cleanup; otherwise publish interruption.
			replaced = objectValue(j.Clone(q.p.frame))
			if replaced.Get("phase") != "owner-lost" {
				replaced.Set("replacedHost", q.p.x.node)
			}
			replaced.Set("phase", "owner-lost")
			replaced.Del("record")
			replaced.Del("recordOutcome")
		}
	}
	id := x.node + ":playbook-queue"
	value, err := q.h.callback(q.ctx, "domainObservations", q.h.defaultUser, j.New("lookupCall", id))
	if err != nil {
		return err
	}
	frame := j.New("domain", "playbook-queue", "callId", id, "user", q.h.defaultUser, "phase", "recover")
	if replaced != nil {
		frame = replaced.Merge(j.New("callId", id))
	}
	for _, value := range values(objectValue(value).Get("active")) {
		previous := objectValue(value)
		if previous.Get("callId") == id && previous.Get("domain") == "playbook-queue" {
			frame = previous
			break
		}
	}
	// Queue cancellation stops dispatch, but an already accepted publication
	// must finish retaining/acknowledging with the still-live execution owner.
	q.p = &playbookPump{x: x, user: q.h.defaultUser, frame: frame}
	if frame.Get("phase") != "recover" {
		q.mu.Lock()
		q.started = true
		q.mu.Unlock()
	}
	return nil
}

func (q *nativePlaybookQueue) advance(phase string, fields *j.Object) error {
	q.p.frame.Del("recordOutcome")
	q.p.frame.Set("phase", phase)
	q.p.frame.Merge(fields)
	return q.p.retain()
}

func (q *nativePlaybookQueue) pump() error {
	if err := q.restore(); err != nil {
		return err
	}
	p := q.p
	q.mu.Lock()
	q.pumping, q.pumpingAt = true, float64(time.Now().UnixMilli())
	q.mu.Unlock()
	for q.ctx.Err() == nil {
		if err := p.retain(); err != nil {
			return err
		}
		item := objectValue(p.frame.Get("item"))
		id := stringValue(item.Get("id"))
		switch p.frame.Get("phase") {
		case "recover":
			if q.work.Err() != nil {
				return nil
			}
			if _, err := p.recordOnce("recover", playbookRecord("recoverInterruptedWorkItems"), playbookRecord("recoverInterruptedPlaybookRuns")); err != nil {
				return err
			}
			if err := q.advance("claim", nil); err != nil {
				return err
			}
		case "claim":
			if q.work.Err() != nil {
				return nil
			}
			q.mu.Lock()
			ready := q.started
			q.mu.Unlock()
			if !ready {
				if _, err := q.h.callback(q.ctx, "playbookCleanupReady", q.h.defaultUser, j.New("ready", true)); err != nil {
					return err
				}
				q.h.startPlaybookCleanup()
			}
			q.mu.Lock()
			q.started, q.lastError = true, nil
			q.mu.Unlock()
			rows, err := p.recordOnce("claim", playbookRecord("claimQueuedExecution"))
			if err != nil {
				return err
			}
			claimed := objectValue(rows[0])
			if claimed.Get("item") == nil {
				if err := q.advance("claim", nil); err != nil {
					return err
				}
				return nil
			}
			if err := q.advance("guard", j.New("item", claimed.Get("item"))); err != nil {
				return err
			}
		case "guard":
			job := j.New("id", "playbook-queue-guard:"+id, "direct", true, "owner", j.New("userId", p.user))
			source := "queued"
			if strings.HasSuffix(stringValue(item.Get("scheduleId")), ":manual") {
				source = "manual"
			}
			reply, err := p.x.waitProvider(q.ctx, job, "tool-effect", j.New("operation", "tool-effect", "job", job,
				"effect", j.New("kind", "playbook-guard", "playbookId", item.Get("playbookId"), "runId", id, "title", item.Get("title"), "source", source)))
			if err != nil {
				return err
			}
			_, err = providerOutcome(reply)
			if err != nil {
				if err := q.advance("finish", j.New("status", "cancelled", "error", err.Error(), "guardJob", job)); err != nil {
					return err
				}
			} else if err := q.advance("running", j.New("guardJob", job)); err != nil {
				return err
			}
		case "running":
			rows, err := p.recordOnce("running", playbookRecord("markWorkItemRunning", id))
			if err != nil {
				return err
			}
			phase := "prepare"
			if rows[0] == nil {
				phase = "release"
			}
			if err := q.advance(phase, nil); err != nil {
				return err
			}
		case "prepare":
			if !p.frame.Has("request") {
				book, err := q.h.toolPlaybook(j.New(), stringValue(item.Get("playbookId")))
				if err != nil {
					return err
				}
				loaded := q.h.setting(stringValue(item.Get("runAsUserId")), "load", nil)
				if loaded.Has("error") {
					return errors.New(stringValue(loaded.Get("error")))
				}
				settings := objectValue(loaded.Get("result"))
				var definition *j.Object
				if book != nil {
					definition = j.New("id", book.Get("id"), "name", book.Get("name"))
					if truthy(settings.Get("defaultModel")) {
						hash, err := playbookValue(q.h.definitions.Execute(j.New("domain", "interpretation", "op", "hash", "args", []any{book}, "userPlaybookDir", filepath.Join(q.h.root, "playbooks"))))
						if err != nil {
							return err
						}
						definition.Set("hash", hash)
					}
				}
				p.frame.Merge(j.New("definition", definition, "request", j.New("playbook", book, "settings", settings,
					"durablePlaybookRunId", id, "initialOutputs", item.Get("inputs"), "ignoreAgentIdle", true)))
				if err := p.retain(); err != nil {
					return err
				}
			}
			request := objectValue(p.frame.Get("request"))
			rows, err := p.recordOnce("prepare", playbookRecord("prepareQueuedExecution", id, p.frame.Get("definition"), objectValue(request.Get("settings")).Get("defaultModel")))
			if err != nil {
				return err
			}
			run := objectValue(objectValue(rows[0]).Get("run"))
			if run == nil {
				if err := q.advance("release", nil); err != nil {
					return err
				}
				continue
			}
			request.Set("reasoningEffort", run.Get("reasoningEffort"))
			if err := q.advance("execute", nil); err != nil {
				return err
			}
		case "execute":
			input := j.New("domain", "playbook-execution", "command", "run", "user", item.Get("runAsUserId"), "executionHost", p.x.node,
				"callId", p.x.node+":queued-playbook:"+id, "runId", id, "streamId", id, "request", p.frame.Get("request"))
			reply := q.h.registeredPlaybook(q.ctx, q.work, input, nil)
			if q.ctx.Err() != nil {
				return context.Cause(q.ctx)
			}
			if reply.Has("next") || reply.Get("retryable") == true {
				return conversations.JobStorageUnavailable(j.String(reply.Get("error")))
			}
			if errors.Is(context.Cause(q.work), conversations.ErrJobShutdown) {
				if err := q.advance("release", nil); err != nil {
					return err
				}
				continue
			}
			status, failure := stringValue(reply.Get("result")), any(nil)
			if reply.Has("error") {
				status, failure = "error", reply.Get("error")
			}
			if status != "done" && status != "cancelled" {
				status = "error"
			}
			if err := q.advance("finish", j.New("status", status, "error", failure)); err != nil {
				return err
			}
		case "owner-lost":
			message := "Native execution owner was replaced while this playbook was running. Its interrupted actions were not repeated; inspect their original outcomes before resuming."
			rows, err := p.recordOnce("owner-lost", playbookRecord("interruptQueuedExecution", id, message))
			if err != nil {
				return err
			}
			run := objectValue(rows[0])
			status := "error"
			switch run.Get("status") {
			case "succeeded":
				status = "done"
			case "cancelled":
				status = "cancelled"
			}
			if err := q.finishReplacedStream(id, status, run.Get("error")); err != nil {
				return err
			}
			if err := q.advance("release", nil); err != nil {
				return err
			}
		case "finish":
			op := playbookRecord("finishQueuedExecution", id, p.frame.Get("status"))
			if p.frame.Get("error") != nil {
				op = playbookRecord("finishWorkItem", id, p.frame.Get("status"), p.frame.Get("error"))
			}
			if _, err := p.recordOnce("finish", op); err != nil {
				return err
			}
			if err := q.advance("release", nil); err != nil {
				return err
			}
		case "release":
			if job := objectValue(p.frame.Get("guardJob")); job != nil {
				if err := p.x.acknowledgeProviders(q.ctx, job); err != nil {
					return err
				}
			}
			for _, field := range []string{"item", "guardJob", "request", "definition", "status", "error", "replacedHost"} {
				p.frame.Del(field)
			}
			phase := "claim"
			if errors.Is(context.Cause(q.work), conversations.ErrJobShutdown) {
				phase = "recover"
			}
			if err := q.advance(phase, nil); err != nil {
				return err
			}
		default:
			return fmt.Errorf("Unknown retained playbook queue phase %q", p.frame.Get("phase"))
		}
	}
	return context.Cause(q.ctx)
}

func (q *nativePlaybookQueue) finishReplacedStream(id, status string, failure any) error {
	p := q.p
	host := stringValue(p.frame.Get("replacedHost"))
	state, _ := q.h.watchPlaybookStream(host, id)
	if state == nil {
		host = p.x.node
		state, _ = q.h.watchPlaybookStream(host, id)
	}
	base := j.New("host", host, "id", id)
	call := func(request *j.Object) (*j.Object, error) {
		reply := q.h.playbookStreamCall(request)
		if reply.Has("error") {
			return nil, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
		}
		stream := objectValue(objectValue(reply.Get("result")).Get("stream"))
		if stream == nil {
			return nil, conversations.JobStorageUnavailable("Original playbook replay remains unavailable")
		}
		return stream, nil
	}
	var err error
	if state == nil {
		state, err = call(base.Copy().Merge(j.New("command", "ensure", "callId", p.frame.Get("callId"))))
		if err != nil {
			return err
		}
	}
	if state.Get("status") == "running" {
		if state.Get("terminal") != true {
			state, err = call(base.Copy().Merge(j.New("command", "emit", "callId", "owner-lost:"+id, "stream", state,
				"event", j.New("type", status, "error", failure))))
			if err != nil {
				return err
			}
		}
		state, err = call(base.Copy().Merge(j.New("command", "finish", "callId", "owner-lost-finished:"+id, "stream", state, "status", status)))
		if err != nil {
			return err
		}
	}
	// Wake existing viewers and retain the same terminal replay with the new
	// physical lifetime. Both registrations keep the existing expiry policy.
	state, err = call(j.New("host", p.x.node, "id", id, "command", "get", "stream", state))
	if err != nil {
		return err
	}
	return q.h.retainPlaybookStream(q.ctx, p.user, p.x.node, id, state)
}
