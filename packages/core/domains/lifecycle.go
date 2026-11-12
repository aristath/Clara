package domains

import (
	"context"
	"errors"
	"log"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// These owners already schedule their own work. Startup retries only their
// readiness handshake; it never creates another dispatcher or physical host.
func (h *Handler) StartServices() {
	h.services.Do(func() {
		starts := map[string]func(context.Context) error{
			"tool execution": func(ctx context.Context) error {
				_, err := h.chatExecutionOwner(ctx, h.defaultUser, j.New())
				return err
			},
			"chat queue":    func(context.Context) error { h.startChatQueue(nil); return nil },
			"compaction":    func(context.Context) error { h.startCompactor(nil); return nil },
			"media cleanup": func(context.Context) error { h.startMediaCleanup(); return nil },
			"notifications": func(ctx context.Context) error { _, err := h.notificationRuntime(ctx, "start"); return err },
		}
		for name, start := range starts {
			h.startService(func(ctx context.Context) {
				warning := ""
				for ctx.Err() == nil {
					err := h.restoreObservations(ctx)
					if err == nil && ctx.Err() == nil {
						err = start(ctx)
					}
					if err == nil {
						return
					}
					if warning != err.Error() && ctx.Err() == nil {
						warning = err.Error()
						log.Printf("Native %s startup retained for recovery: %v", name, err)
					}
					if executionPause(ctx, 250*time.Millisecond, nil) != nil {
						return
					}
				}
			})
		}
	})
}

func (h *Handler) startService(start func(context.Context)) {
	h.serviceStartMu.Lock()
	defer h.serviceStartMu.Unlock()
	if h.servicesStopped.Load() {
		return
	}
	if h.serviceStartContext == nil {
		h.serviceStartContext, h.serviceStartCancel = context.WithCancel(h.done)
	}
	ctx := h.serviceStartContext
	h.serviceStarts.Add(1)
	go func() { defer h.serviceStarts.Done(); start(ctx) }()
}

// Join in-flight readiness handshakes before stopping owners, so a delayed
// startup cannot reopen one after shutdown. Healthy services start independently.
func (h *Handler) stopServiceStarts() {
	h.serviceStartMu.Lock()
	h.servicesStopped.Store(true)
	if h.serviceStartCancel != nil {
		h.serviceStartCancel()
	}
	h.serviceStartMu.Unlock()
	h.serviceStarts.Wait()
}

// Seeding uses the same retained identity continuation as edits and restores.
// A deferred login can proceed while the existing orphan worker repairs it.
func (h *Handler) SeedIdentity(ctx context.Context, user string, deferred bool) error {
	user, err := h.userID(user)
	if err != nil {
		return err
	}
	reply, err := h.runLocalWrite(ctx, j.New("domain", "identity", "op", "mutate", "action", "seed", "user", user, "now", float64(time.Now().UnixMilli())), deferred)
	if err != nil {
		return err
	}
	if reply.Has("error") && reply.Get("code") != "IDENTITY_CONFLICT" {
		return errors.New(stringValue(reply.Get("error")))
	}
	return nil
}

// Native callers use the same prepared-write receipt and recovery worker as
// private HTTP callers. An interrupted caller leaves the original plan alive.
func (h *Handler) runLocalWrite(ctx context.Context, input *j.Object, deferred bool) (*j.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	id, user := stringValue(input.Get("callId")), stringValue(input.Get("user"))
	if id == "" {
		id = uuid()
	}
	input = input.Copy().Merge(j.New("callId", id, "localWrite", true))
	if err := h.rememberPublicWrite(ctx, user, input); err != nil {
		return nil, err
	}
	h.pendingMu.Lock()
	call := h.retainWriteLocked(id, stringValue(input.Get("consumer")), input.Copy().Merge(j.New("recovering", false)))
	h.pendingMu.Unlock()
	for {
		reply := h.advanceWrite(id, call, nil)
		if reply.Get("next") == nil {
			if err := h.rememberObservations(ctx); err != nil {
				return nil, err
			}
			if err := h.forgetPublicWrite(ctx, user, id); err != nil {
				return nil, err
			}
			return reply, nil
		}
		if deferred && contextNumber(reply.Get("delay")) > 0 || ctx.Err() != nil {
			if call.domain == "media-processing-step" && ctx.Err() != nil {
				call.Lock()
				call.input.Set("cancelled", true)
				call.input.Set("shutdown", errors.Is(context.Cause(ctx), conversations.ErrJobShutdown))
				call.Unlock()
			}
			h.pendingMu.Lock()
			call.orphan = true
			h.pendingMu.Unlock()
			go h.finishOrphan(id, call)
			if deferred {
				return j.New(), nil
			}
			return nil, ctx.Err()
		}
		if delay := contextNumber(reply.Get("delay")); delay > 0 {
			_ = executionPause(ctx, time.Duration(delay)*time.Millisecond, nil)
		}
	}
}

// Full shutdown leaves private owner callbacks available until every accepted
// parent and local publication has settled. Core-only replacement uses detach.
func (h *Handler) Drain(ctx context.Context) error {
	h.stopServiceStarts()
	if err := h.stopAudio(ctx); err != nil {
		return err
	}
	h.StopHeartbeat()
	if err := h.stopChatRecall(ctx); err != nil {
		return err
	}
	h.stopSoul(false)
	h.stopThinking(false)
	h.StopAutomations()
	h.stopCalendarSync()
	if err := h.drainCompactor(ctx); err != nil {
		return err
	}
	h.stopCompactor()
	reply := h.playbookQueueCall(ctx, j.New("command", "drain"))
	if reply.Has("error") {
		return errors.New(stringValue(reply.Get("error")))
	}
	h.executionClosing.Store(true)
	reply = h.notificationLifecycle(ctx, "stop")
	if reply.Has("error") {
		return errors.New(stringValue(reply.Get("error")))
	}
	h.stopChatQueue()
	h.stopMediaCleanup()
	h.stopPlaybookCleanup()
	for {
		h.pendingMu.Lock()
		pending := len(h.pending)
		h.pendingMu.Unlock()
		if h.mediaActive.Load() == 0 && pending == 0 {
			break
		}
		if err := executionPause(ctx, 25*time.Millisecond, nil); err != nil {
			return err
		}
	}
	h.executionMu.Lock()
	x := h.execution
	h.executionMu.Unlock()
	if x != nil {
		reply = h.executionCall(ctx, j.New("command", "stop", "executionHost", x.node, "user", h.defaultUser))
		if reply.Has("error") {
			return errors.New(stringValue(reply.Get("error")))
		}
	}
	return h.rememberObservations(ctx)
}
