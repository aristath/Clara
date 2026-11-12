package domains

import (
	"context"
	"log"
	"path/filepath"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Scheduling and execution remain in agenda.Automations. This lifetime attaches
// native activity consumers and the existing application integrations once.
type automationService struct {
	h       *Handler
	ctx     context.Context
	cancel  context.CancelCauseFunc
	mu      sync.Mutex
	stopped bool
	subs    map[string]*activitySubscription
	bridges sync.WaitGroup
	done    chan struct{}
}

func (h *Handler) rawAutomationScope(user string) *j.Object {
	return j.New("directory", filepath.Join(h.root, "users", user, "automations"), "handle", "native", "userId", user)
}

func (h *Handler) StartAutomations() {
	h.automationMu.Lock()
	if h.automationService != nil || h.done.Err() != nil || h.servicesStopped.Load() {
		h.automationMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancelCause(h.done)
	s := &automationService{h: h, ctx: ctx, cancel: cancel, subs: map[string]*activitySubscription{}, done: make(chan struct{})}
	h.automationService = s
	h.automationMu.Unlock()
	// Subscribe before other startup producers. This discovery reads names only;
	// an unhealthy user's store cannot block another user's subscription.
	if ids, err := h.automationNative(j.New("op", "userIds", "usersDirectory", filepath.Join(h.root, "users"), "defaultUserId", h.defaultUser)); err == nil {
		for _, id := range values(ids) {
			h.startAutomationBridge(h.rawAutomationScope(j.String(id)))
		}
	} else {
		log.Printf("Automation activity subscriptions will recover: %v", err)
	}
	go func() {
		defer close(s.done)
		scope := h.rawAutomationScope(h.defaultUser).Merge(j.New("todosDirectory", filepath.Join(h.root, "shared/todos"), "eventsDirectory", filepath.Join(h.root, "shared/events"), "eventHandle", "", "usersDirectory", filepath.Join(h.root, "users"), "defaultUserId", h.defaultUser))
		for s.ctx.Err() == nil {
			s.mu.Lock()
			stopped := s.stopped
			s.mu.Unlock()
			if stopped {
				return
			}
			if err := h.restoreObservations(s.ctx); err != nil {
				log.Printf("Automation runtime restoration will retry: %v", err)
			} else {
				s.mu.Lock()
				if s.stopped || s.ctx.Err() != nil {
					s.mu.Unlock()
					return
				}
				// Dispatch registers the existing runtime synchronously. Stop cannot
				// miss admission and leave a later runtime waiting after shutdown.
				result := h.agenda.Dispatch(j.Encode(scope.Copy().Merge(j.New("domain", "automations", "calendarConfig", filepath.Join(h.appRoot, "data/calendar.json"), "op", "executionRuntime"))))
				s.mu.Unlock()
				if _, err := automationOwnerValue(<-result); err != nil && s.ctx.Err() == nil {
					log.Printf("Automation runtime retained for recovery: %v", err)
				}
			}
			if err := executionPause(s.ctx, 3*time.Second, nil); err != nil {
				return
			}
		}
	}()
}

func (h *Handler) startAutomationBridge(scope *j.Object) {
	h.automationMu.Lock()
	s := h.automationService
	h.automationMu.Unlock()
	if s == nil {
		return
	}
	user := stringValue(scope.Get("userId"))
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped || s.ctx.Err() != nil || s.subs[user] != nil {
		return
	}
	sub := h.activity.subscribeInternal(user, "")
	s.subs[user] = sub
	s.bridges.Add(1)
	go func() {
		defer s.bridges.Done()
		defer sub.close()
		for s.ctx.Err() == nil {
			for _, value := range sub.drain() {
				envelope := objectValue(value)
				for {
					err := h.restoreObservations(s.ctx)
					if err == nil {
						_, err = h.automationNative(scope.Copy().Merge(j.New("op", "executionActivity", "envelope", envelope)))
					}
					if s.ctx.Err() != nil {
						return
					}
					if err == nil {
						break
					}
					log.Printf("Automation activity remains pending for %s: %v", user, err)
					if failure, ok := err.(automationApplicationError); ok && failure.detail.Get("code") == "automation_domain" {
						break // Isolate an invalid envelope; keep healthy activity flowing.
					}
					if err := executionPause(s.ctx, 3*time.Second, nil); err != nil {
						return
					}
				}
				h.wakeAutomations(false)
				h.activityCall(s.ctx, j.New("user", user, "request", j.New("command", "ack", "id", sub.id, "seq", envelope.Get("seq"))))
			}
			if sub.drained() {
				return
			}
			select {
			case <-s.ctx.Done():
			case <-sub.wake:
			}
		}
	}()
}

func (h *Handler) wakeAutomations(schedule bool) {
	_, _ = h.automationNative(j.New("op", "executionWake", "schedule", schedule))
}

// Full releases stop admission and drain accepted actions before detaching. A
// Core-only replacement instead cancels just local observers with this cause.
func (h *Handler) StopAutomations() {
	h.automationMu.Lock()
	s := h.automationService
	h.automationMu.Unlock()
	if s == nil {
		return
	}
	s.mu.Lock()
	s.stopped = true
	for _, sub := range s.subs {
		sub.beginDrain()
	}
	s.mu.Unlock()
	_, _ = h.automationNative(j.New("op", "executionRuntimeStop"))
	s.bridges.Wait()
	s.cancel(nil)
	<-s.done
	h.automationMu.Lock()
	if h.automationService == s {
		h.automationService = nil
	}
	h.automationMu.Unlock()
}

func (h *Handler) detachAutomations() {
	h.automationMu.Lock()
	s := h.automationService
	h.automationMu.Unlock()
	if s != nil {
		s.cancel(conversations.ErrJobDetached)
	}
	h.agenda.Automations.Detach(conversations.ErrJobDetached)
	if s != nil {
		s.bridges.Wait()
		<-s.done
	}
}
