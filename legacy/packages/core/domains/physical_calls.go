package domains

import (
	"context"
	"errors"
	"sync"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// These are physical handles and raw outcomes, not another job scheduler or
// durable store. Their owner outlives a replaceable Core observer.
type physicalCalls struct {
	mu      sync.Mutex
	ctx     context.Context
	calls   *j.Object
	running sync.WaitGroup
	closed  bool
	execute func(context.Context, *j.Object, *physicalCall) *j.Object
}

type physicalCall struct {
	mu, releaseMu         sync.Mutex
	id, user, fingerprint string
	input, reply          *j.Object
	ctx                   context.Context
	cancel                context.CancelCauseFunc
	events                []any
	base                  int
	changed               chan struct{}
	control               func(*j.Object) (any, error)
	release               func() error
}

func newPhysicalCalls(ctx context.Context, execute func(context.Context, *j.Object, *physicalCall) *j.Object) *physicalCalls {
	return &physicalCalls{ctx: ctx, calls: j.New(), execute: execute}
}

func (p *physicalCall) notify() {
	close(p.changed)
	p.changed = make(chan struct{})
}

func (p *physicalCall) publish(event any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for objectValue(p.input.Get("effect")).Get("kind") == "playbook-javascript" && len(p.events) >= 128 && p.ctx.Err() == nil {
		changed := p.changed
		p.mu.Unlock()
		select {
		case <-changed:
		case <-p.ctx.Done():
		}
		p.mu.Lock()
	}
	p.events = append(p.events, j.Clone(event))
}

func (p *physicalCall) setControl(control func(*j.Object) (any, error)) {
	p.mu.Lock()
	p.control = control
	p.mu.Unlock()
}

func (p *physicalCall) retain(release func() error) {
	p.mu.Lock()
	p.release = release
	p.mu.Unlock()
}

func (c *physicalCalls) inventory(user string) []any {
	c.mu.Lock()
	entries := []*physicalCall{}
	for _, entry := range c.calls.Values() {
		call := entry.(*physicalCall)
		if call.user == user {
			entries = append(entries, call)
		}
	}
	c.mu.Unlock()
	rows := []any{}
	for _, call := range entries {
		call.mu.Lock()
		rows = append(rows, objectValue(j.Clone(call.reply)).Merge(j.New("id", call.id, "input", j.Clone(call.input))))
		call.mu.Unlock()
	}
	return rows
}

func physicalCancellation(args *j.Object) error {
	if args.Get("shutdown") == true {
		return conversations.ErrJobShutdown
	}
	return errors.New("Tool invocation cancelled")
}

func (c *physicalCalls) run(call *physicalCall) {
	defer c.running.Done()
	var outcome *j.Object
	if call.ctx.Err() != nil {
		outcome = j.New("failure", j.New("message", context.Cause(call.ctx).Error(), "storage", false, "outcomeUnknown", false))
	} else {
		outcome = c.execute(call.ctx, objectValue(j.Clone(call.input)), call)
	}
	call.mu.Lock()
	call.reply = outcome.Copy().Merge(j.New("status", "done", "receipt", uuid()))
	call.mu.Unlock()
}

func (c *physicalCalls) request(user string, args *j.Object) (*j.Object, error) {
	id := stringValue(args.Get("id"))
	if id == "" {
		return nil, errors.New("Provider invocation identity is required")
	}
	command, key := stringValue(args.Get("command")), string(j.Encode([]any{user, id}))
	var input *j.Object
	fingerprint := ""
	if command == "start" {
		input = objectValue(j.Clone(args.Get("input")))
		if objectValue(objectValue(input.Get("job")).Get("owner")).Get("userId") != user {
			return nil, errors.New("Provider invocation owner does not match")
		}
		safe, numbers := j.EncodeSpecialNumbers(input)
		objectValue(safe).Set("numbers", numbers)
		var err error
		fingerprint, err = mediaFingerprint(safe)
		if err != nil {
			return nil, err
		}
	}
	c.mu.Lock()
	call, _ := c.calls.Get(key).(*physicalCall)
	created := false
	if command == "start" {
		if call != nil && call.fingerprint != fingerprint {
			c.mu.Unlock()
			return nil, errors.New("Provider invocation identity already belongs to another action")
		}
		if call == nil {
			if c.closed {
				c.mu.Unlock()
				return nil, errors.New("Physical execution is stopping")
			}
			ctx, cancel := context.WithCancelCause(c.ctx)
			call = &physicalCall{id: id, user: user, input: input, fingerprint: fingerprint,
				ctx: ctx, cancel: cancel, reply: j.New("status", "running"), changed: make(chan struct{})}
			c.calls.Set(key, call)
			c.running.Add(1)
			created = true
		}
	}
	c.mu.Unlock()
	if call == nil {
		if command != "start" && command != "status" && command != "cancel" && command != "ack" && command != "control" {
			return nil, errors.New("Unknown provider invocation operation")
		}
		return j.New("status", "missing"), nil
	}
	if command == "cancel" || command == "start" && args.Get("cancelled") == true {
		call.cancel(physicalCancellation(args))
	}
	if command == "ack" {
		// Cleanup may block or need repair. Share it across concurrent acks,
		// keeping the original result until cleanup actually succeeds.
		call.releaseMu.Lock()
		defer call.releaseMu.Unlock()
		call.mu.Lock()
		matched := call.reply.Get("status") == "done" && args.Get("receipt") == call.reply.Get("receipt")
		release := call.release
		call.mu.Unlock()
		if matched {
			c.mu.Lock()
			present := c.calls.Get(key) == call
			c.mu.Unlock()
			if present && release != nil {
				if err := release(); err != nil {
					return nil, err
				}
			}
			c.mu.Lock()
			if c.calls.Get(key) == call {
				c.calls.Del(key)
			}
			c.mu.Unlock()
			call.cancel(nil)
			return j.New("status", "missing"), nil
		}
	} else if command != "start" && command != "status" && command != "cancel" && command != "control" {
		return nil, errors.New("Unknown provider invocation operation")
	}
	call.mu.Lock()
	control := call.control
	call.mu.Unlock()
	var controlled any
	if control != nil {
		value := objectValue(args.Get("control"))
		if command != "control" {
			value = j.New("type", "observe")
		}
		var err error
		controlled, err = control(value)
		if err != nil {
			return nil, err
		}
	}
	call.mu.Lock()
	reply := objectValue(j.Clone(call.reply))
	if control != nil {
		field := "pending"
		if command == "control" {
			field = "controlValue"
		}
		reply.Set(field, j.Clone(controlled))
	}
	if after, ok := args.Get("after").(float64); ok && j.SafeInteger(after) && after >= 0 {
		offset := int(after)
		if objectValue(call.input.Get("effect")).Get("kind") == "playbook-javascript" && args.Get("consumed") == after && offset > call.base {
			count := min(offset-call.base, len(call.events))
			call.events, call.base = call.events[count:], call.base+count
			call.notify()
		}
		start := min(max(0, offset-call.base), len(call.events))
		end := min(start+128, len(call.events))
		reply.Set("progress", j.New("events", j.Clone(call.events[start:end]), "after", float64(offset+end-start), "more", offset+end-start < call.base+len(call.events)))
	}
	call.mu.Unlock()
	if created {
		go c.run(call)
	}
	return reply, nil
}
