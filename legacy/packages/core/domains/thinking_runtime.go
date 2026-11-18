package domains

import (
	"context"
	"log"
	"sync"
	"sync/atomic"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// These three application timers compose the existing conversation policy and
// ordinary chat owner. Accepted work remains in its canonical/opaque receipts.
type thinkingRuntime struct {
	cancel  context.CancelCauseFunc
	stopped atomic.Bool
	stop    chan struct{}
	wake    [3]chan struct{}
	done    chan struct{}
}

func (h *Handler) StartThinking() {
	h.thinkingMu.Lock()
	defer h.thinkingMu.Unlock()
	if h.thinking != nil || h.done.Err() != nil || h.executionClosing.Load() || h.servicesStopped.Load() {
		return
	}
	ctx, cancel := context.WithCancelCause(h.done)
	s := &thinkingRuntime{cancel: cancel, stop: make(chan struct{}), done: make(chan struct{})}
	for i := range s.wake {
		s.wake[i] = make(chan struct{}, 1)
	}
	h.thinking = s
	var workers sync.WaitGroup
	workers.Add(3)
	var fairness *j.Object
	pumps := []func() (time.Duration, error){
		func() (time.Duration, error) {
			delay, next, err := h.autonomyTick(ctx, fairness)
			fairness = next
			return delay, err
		},
		func() (time.Duration, error) { return h.thoughtTick(ctx) },
		func() (time.Duration, error) { return h.followUpTick(ctx) },
	}
	names := []string{"Autonomy", "Private thought", "Follow-up"}
	for i, pump := range pumps {
		go func() {
			defer workers.Done()
			lastError := ""
			for !s.stopped.Load() && ctx.Err() == nil {
				delay, err := pump()
				if err != nil && ctx.Err() == nil {
					if err.Error() != lastError {
						log.Printf("%s work retained for recovery: %v", names[i], err)
						lastError = err.Error()
					}
					delay = time.Second
				} else if err == nil {
					lastError = ""
				}
				if s.stopped.Load() {
					return
				}
				if delay < time.Millisecond {
					delay = time.Millisecond
				}
				timer := time.NewTimer(delay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-s.stop:
					timer.Stop()
					return
				case <-s.wake[i]:
					timer.Stop()
				case <-timer.C:
				}
			}
		}()
	}
	go func() { workers.Wait(); close(s.done) }()
}

func (h *Handler) wakeThinking() {
	h.thinkingMu.Lock()
	defer h.thinkingMu.Unlock()
	if s := h.thinking; s != nil && !s.stopped.Load() {
		for _, wake := range s.wake {
			select {
			case wake <- struct{}{}:
			default:
			}
		}
	}
}

// Full quiescence drains one admitted cycle/generation; replacement detaches
// only these observers. The chat/execution owner retains the actual work.
func (h *Handler) stopThinking(detach bool) {
	h.thinkingMu.Lock()
	s := h.thinking
	if s != nil {
		if !s.stopped.Swap(true) {
			close(s.stop)
		}
		if detach {
			s.cancel(conversations.ErrJobDetached)
		}
	}
	h.thinkingMu.Unlock()
	if s == nil {
		return
	}
	defer func() {
		s.cancel(nil)
		h.thinkingMu.Lock()
		if h.thinking == s {
			h.thinking = nil
		}
		h.thinkingMu.Unlock()
	}()
	<-s.done
	if !detach {
		// Follow-up admission returns while ordinary chat keeps running. Drain
		// those same retained invocations, not just their timer's pump.
		warned := false
		for {
			value, err := h.callback(h.done, "domainObservations", h.defaultUser, nil)
			if active, ok := objectValue(value).Get("active").([]any); err == nil && ok {
				for _, raw := range active {
					frame := objectValue(raw)
					if frame.Get("domain") == "chat-runtime" {
						if err := h.waitChatRun(h.done, stringValue(frame.Get("user")), stringValue(frame.Get("runId"))); err != nil {
							return
						}
					}
				}
				break
			}
			if !warned {
				log.Printf("Thinking quiescence retains accepted work while observations recover: %v", err)
				warned = true
			}
			if executionPause(h.done, 250*time.Millisecond, nil) != nil {
				return
			}
		}
	}
}
