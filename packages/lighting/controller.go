package lighting

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/sys/unix"
	"math"
	"net"
	"slices"
	"sync"
	"syscall"
	"time"
)

func clockMS() float64 {
	var ts unix.Timespec
	if err := unix.ClockGettime(unix.CLOCK_MONOTONIC, &ts); err != nil {
		panic(err)
	}
	return float64(ts.Sec)*1000 + float64(ts.Nsec)/1e6
}

type playback struct {
	plan               *j.Object
	animation          Animation
	device             LightingDevice
	ctx                context.Context
	cancel             context.CancelFunc
	done               chan struct{}
	finish             sync.Once
	accepted, finished bool
	cycle              float64
}
type Controller struct {
	address    string
	connect    func(context.Context) (LightingDevice, error)
	root       context.Context
	mu         sync.Mutex
	operations sync.Mutex
	current    *playback
	doneID     string
	lastOrder  float64
	lastError  string
	closing    bool
	lease      net.Listener
}

func NewController(ctx context.Context, address string) *Controller {
	return &Controller{root: ctx, address: address, connect: func(ctx context.Context) (LightingDevice, error) { return Connect(ctx, address) }}
}

// The kernel releases this abstract socket on process death. It is only a mutex,
// never an RPC endpoint, and prevents overlapping replacement workers writing.
func (c *Controller) claim(ctx context.Context) error {
	if c.lease != nil {
		return nil
	}
	key := sha256.Sum256([]byte(c.address))
	for {
		listener, err := net.Listen("unix", fmt.Sprintf("\x00clara-lighting-%x", key[:16]))
		if err == nil {
			c.lease = listener
			return nil
		}
		if !errors.Is(err, syscall.EADDRINUSE) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
}
func (c *Controller) admit(order float64) error {
	if !j.SafeInteger(order) || order < 1 {
		return inputError("Invalid lighting command order")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closing {
		return fmt.Errorf("LED controller is shutting down")
	}
	if order < c.lastOrder {
		return fmt.Errorf("Lighting command was superseded")
	}
	if order > c.lastOrder {
		c.lastOrder = order
		if c.current != nil {
			c.current.cancel()
		}
	}
	return nil
}
func (c *Controller) check(order float64) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closing {
		return fmt.Errorf("LED controller is shutting down")
	}
	if order != c.lastOrder {
		return fmt.Errorf("Lighting command was superseded")
	}
	return nil
}
func (c *Controller) finish(run *playback) {
	run.finish.Do(func() {
		run.cancel()
		if run.device != nil {
			run.device.Close()
		}
		c.mu.Lock()
		run.finished = true
		if run.accepted {
			c.doneID = text(run.plan.Get("id"))
		}
		if c.current == run {
			c.current = nil
		}
		c.mu.Unlock()
		close(run.done)
	})
}
func (c *Controller) drain() {
	c.mu.Lock()
	run := c.current
	if run != nil {
		run.cancel()
	}
	accepted := run != nil && run.accepted
	c.mu.Unlock()
	if run == nil {
		return
	}
	if !accepted {
		c.finish(run)
	} else {
		<-run.done
	}
}
func (c *Controller) Playback() *j.Object {
	c.mu.Lock()
	defer c.mu.Unlock()
	var animation any
	if run := c.current; run != nil && !run.finished {
		animation = j.New("name", run.animation.Name, "started_at", run.plan.Get("startedAt"), "cycle", run.cycle, "repeat", run.animation.Repeat)
		if controls := object(run.plan.Get("controls")); controls != nil {
			object(animation).Merge(controls)
		}
	}
	var lastError any
	if c.lastError != "" {
		lastError = c.lastError
	}
	return j.New("playing", animation != nil, "animation", animation, "last_error", lastError)
}
func (c *Controller) State() *j.Object {
	c.mu.Lock()
	defer c.mu.Unlock()
	var id any
	if c.current != nil && !c.current.finished {
		id = c.current.plan.Get("id")
	}
	return j.New("order", c.lastOrder, "id", id)
}
func (c *Controller) recordError(err error) { c.mu.Lock(); c.lastError = err.Error(); c.mu.Unlock() }
func (c *Controller) runError(run *playback, err error) {
	if run.ctx.Err() == nil {
		c.recordError(err)
	}
}
func (c *Controller) open(run *playback) (frame Frame, err error) {
	defer func() {
		if err != nil {
			c.runError(run, err)
		}
	}()
	if err = c.claim(run.ctx); err != nil {
		return nil, err
	}
	run.device, err = c.connect(run.ctx)
	if err != nil {
		return nil, err
	}
	if err = run.device.Prepare(); err != nil {
		return nil, err
	}
	frame, err = run.device.Read()
	if err != nil {
		return nil, err
	}
	if len(frame) != LEDCount {
		return nil, fmt.Errorf("Expected 24 configured case LEDs")
	}
	return frame, nil
}
func (c *Controller) Prepare(ctx context.Context, id string, order float64, compiled *j.Object) (*j.Object, error) {
	animation := parseAnimation(compiled.Get("animation"))
	selectedTarget := target(compiled.Get("target"))
	if id == "" {
		return nil, inputError("A lighting command identity is required")
	}
	if err := c.admit(order); err != nil {
		return nil, err
	}
	c.operations.Lock()
	defer c.operations.Unlock()
	if err := c.check(order); err != nil {
		return nil, err
	}
	c.mu.Lock()
	existing := c.current
	if existing != nil && text(existing.plan.Get("id")) == id {
		p := existing.plan
		c.mu.Unlock()
		return p, nil
	}
	c.mu.Unlock()
	c.drain()
	runCtx, cancel := context.WithCancel(c.root)
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	run := &playback{animation: animation, ctx: runCtx, cancel: cancel, done: make(chan struct{})}
	run.plan = j.New("id", id, "order", order, "animation", run.animation.value(), "controls", compiled.Get("controls"), "startedAt", float64(time.Now().UnixMilli()), "address", c.address)
	c.mu.Lock()
	c.current = run
	c.lastError = ""
	c.mu.Unlock()
	prepared := false
	defer func() {
		if !prepared {
			c.finish(run)
		}
	}()
	frame, err := c.open(run)
	if err != nil {
		return nil, err
	}
	target := selectedTarget
	if target != "all" {
		start := 0
		if target == "bottom" {
			start = 12
		}
		for i := range run.animation.Steps {
			colors := append(Frame{}, run.animation.Steps[i].Colors...)
			for led := range colors {
				if led < start || led >= start+12 {
					colors[led] = frame[led]
				}
			}
			run.animation.Steps[i].Colors = colors
		}
	}
	if err := runCtx.Err(); err != nil {
		return nil, err
	}
	if err := c.check(order); err != nil {
		return nil, err
	}
	c.mu.Lock()
	run.plan.Set("animation", run.animation.value())
	run.plan.Set("initial", frameValue(frame))
	run.plan.Set("clock", clockMS())
	c.mu.Unlock()
	prepared = true
	return run.plan, nil
}
func (c *Controller) Commit(ctx context.Context, plan *j.Object) (*j.Object, error) {
	if plan == nil {
		return nil, fmt.Errorf("A prepared lighting command is required")
	}
	order := number(plan.Get("order"))
	if !j.SafeInteger(order) || order < 1 || text(plan.Get("id")) == "" || text(plan.Get("address")) != c.address {
		return nil, fmt.Errorf("Invalid prepared lighting command")
	}
	animation := parseAnimation(plan.Get("animation"))
	initial := frameFrom(plan.Get("initial"))
	clock := number(plan.Get("clock"))
	if len(initial) != LEDCount || !finite(clock) || clock < 0 || clock > clockMS() {
		return nil, fmt.Errorf("Invalid prepared lighting frame")
	}
	for i, color := range initial {
		initial[i] = hexColor(color)
	}
	if err := c.admit(order); err != nil {
		return nil, err
	}
	c.operations.Lock()
	defer c.operations.Unlock()
	if err := c.check(order); err != nil {
		return nil, err
	}
	c.mu.Lock()
	run := c.current
	completed := c.doneID == text(plan.Get("id")) && run == nil
	c.mu.Unlock()
	if completed {
		return c.Playback(), nil
	}
	if run != nil && text(run.plan.Get("id")) == text(plan.Get("id")) {
		c.mu.Lock()
		accepted := run.accepted
		c.mu.Unlock()
		if accepted {
			return c.Playback(), nil
		}
	} else {
		c.drain()
		runCtx, cancel := context.WithCancel(c.root)
		run = &playback{plan: plan, animation: animation, ctx: runCtx, cancel: cancel, done: make(chan struct{})}
		c.mu.Lock()
		c.current = run
		c.lastError = ""
		c.mu.Unlock()
		stopCaller := context.AfterFunc(ctx, cancel)
		defer stopCaller()
		if _, err := c.open(run); err != nil {
			c.finish(run)
			return nil, err
		}
	}
	ready := make(chan error, 1)
	go c.render(run, initial, ready, ctx)
	if err := <-ready; err != nil {
		return nil, err
	}
	return c.Playback(), nil
}
func (c *Controller) render(run *playback, initial Frame, ready chan<- error, caller context.Context) {
	defer c.finish(run)
	stop := context.AfterFunc(caller, run.cancel)
	defer stop()
	accepted := false
	frame := initial
	verify := func(expected Frame) error {
		actual, err := run.device.Read()
		if err != nil {
			return err
		}
		if !slices.Equal(actual, expected) {
			return fmt.Errorf("OpenRGB LED readback does not match the requested colors")
		}
		return nil
	}
	work := func() error {
		for {
			if err := run.ctx.Err(); err != nil {
				return err
			}
			elapsed := clockMS() - number(run.plan.Get("clock"))
			sampled := animationFrame(run.animation, initial, elapsed)
			c.mu.Lock()
			run.cycle = sampled.Cycle
			c.mu.Unlock()
			if !accepted || !slices.Equal(frame, sampled.Colors) {
				if err := run.device.Write(sampled.Colors); err != nil {
					return err
				}
				frame = sampled.Colors
				if !accepted {
					if err := verify(frame); err != nil {
						return err
					}
					if err := run.ctx.Err(); err != nil {
						return err
					}
					stop()
					c.mu.Lock()
					run.accepted = true
					c.mu.Unlock()
					accepted = true
					ready <- nil
				}
			}
			if sampled.Done {
				return verify(frame)
			}
			elapsed = clockMS() - number(run.plan.Get("clock"))
			next := math.Floor(elapsed/50+1) * 50
			if run.animation.Repeat > 0 {
				next = math.Min(next, run.animation.cycleMS()*run.animation.Repeat)
			}
			delay := math.Max(0, next-elapsed)
			timer := time.NewTimer(time.Duration(delay * float64(time.Millisecond)))
			select {
			case <-run.ctx.Done():
				timer.Stop()
				return run.ctx.Err()
			case <-timer.C:
			}
		}
	}
	if err := work(); err != nil {
		if run.ctx.Err() == nil {
			c.recordError(err)
		}
		if !accepted {
			ready <- err
		}
	}
}
func (c *Controller) Wait(ctx context.Context, plan *j.Object) (*j.Object, error) {
	if _, err := c.Commit(ctx, plan); err != nil {
		return nil, err
	}
	c.mu.Lock()
	run := c.current
	c.mu.Unlock()
	if run != nil && text(run.plan.Get("id")) == text(plan.Get("id")) {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-run.done:
		}
	}
	return c.Playback(), nil
}
func (c *Controller) Stop(order float64) (*j.Object, error) {
	if err := c.admit(order); err != nil {
		return nil, err
	}
	c.operations.Lock()
	defer c.operations.Unlock()
	if err := c.check(order); err != nil {
		return nil, err
	}
	c.drain()
	return c.Playback(), nil
}
func (c *Controller) Discard(id string) {
	c.operations.Lock()
	defer c.operations.Unlock()
	c.mu.Lock()
	run := c.current
	discard := run != nil && text(run.plan.Get("id")) == id && !run.accepted
	c.mu.Unlock()
	if discard {
		c.drain()
	}
}
func (c *Controller) Status(ctx context.Context) *j.Object {
	device, err := c.connect(ctx)
	if err != nil {
		return j.New("connected", false, "error", err.Error()).Merge(c.Playback())
	}
	defer device.Close()
	frame, err := device.Read()
	if err != nil {
		return j.New("connected", false, "error", err.Error()).Merge(c.Playback())
	}
	top := min(12, len(frame))
	return j.New("connected", true, "led_count", len(frame), "top", frameValue(frame[:top]), "bottom", frameValue(frame[top:]), "verification", "SDK state").Merge(c.Playback())
}
func (c *Controller) Shutdown() {
	c.mu.Lock()
	c.closing = true
	if c.current != nil {
		c.current.cancel()
	}
	c.mu.Unlock()
	c.operations.Lock()
	defer c.operations.Unlock()
	c.drain()
	if c.lease != nil {
		_ = c.lease.Close()
		c.lease = nil
	}
}
