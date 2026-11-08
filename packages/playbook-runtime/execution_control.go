package playbooks

import (
	"context"
	"fmt"
	"math"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

type StepTimeoutError struct{ Seconds float64 }

func (e *StepTimeoutError) Error() string { return fmt.Sprintf("Step timed out after %gs", e.Seconds) }

// ExecutionControl counts active execution time. Waiting for agent admission
// pauses the same budget; resuming never grants the step a fresh timeout.
type ExecutionControl struct {
	Context    context.Context
	cancel     context.CancelCauseFunc
	stopParent func() bool
	mu         sync.Mutex
	remaining  time.Duration
	started    time.Time
	timer      *time.Timer
	generation uint64
	timeout    *StepTimeoutError
	observe    func(*Object) error
}

func NewExecutionControl(parent context.Context, timeout float64) *ExecutionControl {
	seconds := math.Max(0, math.Min(24*60*60, math.Floor(timeout)))
	c := &ExecutionControl{Context: parent}
	if seconds <= 0 {
		return c
	}
	c.Context, c.cancel = context.WithCancelCause(context.WithoutCancel(parent))
	c.stopParent = context.AfterFunc(parent, func() { c.cancel(context.Cause(parent)) })
	if parent.Err() != nil {
		c.cancel(context.Cause(parent))
	}
	c.remaining = time.Duration(seconds * float64(time.Second))
	c.timeout = &StepTimeoutError{Seconds: seconds}
	return c
}

func (c *ExecutionControl) Start() {
	c.mu.Lock()
	if c.cancel == nil || c.timer != nil || c.Context.Err() != nil {
		c.mu.Unlock()
		return
	}
	if c.remaining <= 0 {
		c.cancel(c.timeout)
		c.mu.Unlock()
		return
	}
	c.started = time.Now()
	c.generation++
	generation := c.generation
	c.timer = time.AfterFunc(c.remaining, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.generation == generation && c.timer != nil {
			c.cancel(c.timeout)
		}
	})
	observe, state := c.observe, c.snapshotLocked()
	c.mu.Unlock()
	if observe != nil {
		if err := observe(state); err != nil {
			c.cancel(err)
		}
	}
}

func (c *ExecutionControl) Pause() {
	c.mu.Lock()
	if c.timer == nil {
		c.mu.Unlock()
		return
	}
	c.timer.Stop()
	c.timer = nil
	c.generation++
	c.remaining = max(0, c.remaining-time.Since(c.started))
	observe, state := c.observe, c.snapshotLocked()
	c.mu.Unlock()
	if observe != nil {
		if err := observe(state); err != nil {
			c.cancel(err)
		}
	}
}

func (c *ExecutionControl) snapshotLocked() *Object {
	started := float64(0)
	if !c.started.IsZero() {
		started = float64(c.started.UnixNano()) / float64(time.Millisecond)
	}
	return j.New("remainingMs", float64(c.remaining)/float64(time.Millisecond), "active", c.timer != nil, "startedAt", started, "timedOut", c.timeout != nil && context.Cause(c.Context) == c.timeout)
}

func (c *ExecutionControl) snapshot() *Object {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.snapshotLocked()
}

func (c *ExecutionControl) restore(state *Object) {
	if c.timeout == nil || state == nil {
		return
	}
	c.remaining = time.Duration(number(state.Get("remainingMs")) * float64(time.Millisecond))
	if state.Get("timedOut") == true {
		c.cancel(c.timeout)
		return
	}
	if state.Get("active") == true {
		started := time.Unix(0, int64(number(state.Get("startedAt"))*float64(time.Millisecond)))
		c.remaining = max(0, c.remaining-max(0, time.Since(started)))
		c.Start()
	}
}

// Clear releases the timer/listener without cancelling an accepted effect.
func (c *ExecutionControl) Clear() {
	c.mu.Lock()
	c.observe = nil
	c.mu.Unlock()
	c.Pause()
	if c.stopParent != nil {
		c.stopParent()
	}
}
