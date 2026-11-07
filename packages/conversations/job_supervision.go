package conversations

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"time"
)

// Discover reserves accepted work from every configured or existing profile
// before allowing another job to acquire a shared resource. Failures leave that
// admission barrier closed; independent jobs can still run.
func (h *JobHost) Discover(directory string, configured []any) error {
	h.mu.Lock()
	if h.stopping {
		h.mu.Unlock()
		return ErrJobShutdown
	}
	h.initializing = true
	h.mu.Unlock()
	users, err := jobProfiles(New("directory", directory, "configured", configured))
	if err != nil {
		return err
	}
	failures := []error{}
	for _, user := range users {
		profile, err := h.Profile(str(user), filepath.Join(directory, str(user), "actions"))
		if err == nil {
			err = profile.RestoreReservations()
		}
		if err != nil {
			failures = append(failures, err)
		}
	}
	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	h.mu.Lock()
	h.initializing = false
	h.mu.Unlock()
	return nil
}

// Run owns the job-supervision timer. Stopping this timer does not cancel a
// physical action; explicit Stop drains the host and settles accepted outcomes.
func (h *JobHost) Run(ctx context.Context, directory string, configured func(context.Context) ([]any, error)) {
	h.mu.Lock()
	h.initializing = true
	h.mu.Unlock()
	timer := time.NewTicker(jobPollDelay)
	defer timer.Stop()
	nextDiscovery := time.Time{}
	discovered := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-h.stopDone:
			return
		case <-h.detached.Done():
			return
		default:
		}
		if !discovered && !time.Now().Before(nextDiscovery) {
			users, err := jobEffect(func() ([]any, error) { return configured(ctx) })
			if err == nil {
				err = h.Discover(directory, users)
			}
			if err != nil {
				log.Printf("Tool job profile recovery will retry: %v", err)
				nextDiscovery = time.Now().Add(jobStorageDelay)
			} else {
				discovered = true
			}
		}
		h.mu.Lock()
		profiles := make([]*JobExecutor, 0, len(h.profileOrder))
		for _, root := range h.profileOrder {
			profiles = append(profiles, h.profiles[root])
		}
		h.mu.Unlock()
		for _, profile := range profiles {
			profile.supervise(ctx)
		}
		select {
		case <-ctx.Done():
			return
		case <-h.stopDone:
			return
		case <-h.detached.Done():
			return
		case <-timer.C:
		}
	}
}

func (p *JobExecutor) supervise(ctx context.Context) {
	if !p.tickMu.TryLock() {
		return
	}
	p.host.mu.Lock()
	stopping := p.host.stopping
	p.host.mu.Unlock()
	if stopping {
		p.tickMu.Unlock()
		return
	}
	err := p.recover()
	if err == nil {
		err = p.schedule()
	}
	if err != nil {
		p.tickMu.Unlock()
		log.Printf("Tool job supervision will retry: %v", err)
		return
	}
	// Native admission follows profile order. Slow delivery/continuation calls
	// run independently so they cannot stall another profile's healthy work.
	go func() {
		defer p.tickMu.Unlock()
		if err := p.deliver(); err != nil {
			log.Printf("Tool result delivery will retry: %v", err)
			return
		}
		if time.Since(p.cleanedAt) > jobCleanupDelay {
			if _, err := p.call("toolContext", New("command", "checkpoint-prune", "directory", filepath.Join(filepath.Dir(p.root), "chats"), "userId", p.user, "now", float64(time.Now().UnixMilli()))); err != nil {
				log.Printf("Tool checkpoint cleanup deferred; saved work preserved: %v", err)
			}
			p.cleanedAt = time.Now()
		}
		if p.host.effects.Continue != nil {
			if _, err := jobEffect(func() (bool, error) { return true, p.host.effects.Continue(p.host.detached, p.user) }); err != nil {
				log.Printf("Tool failure continuation will retry: %v", err)
			}
		}
	}()
}
