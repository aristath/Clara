package automations

import (
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"sync"
	"time"
)

type callbackSession struct {
	ctx    context.Context
	cancel context.CancelFunc
}

type callback struct {
	request *Object
	ctx     context.Context
	sent    bool
	done    chan struct{}
	value   any
	err     error
}

// A mailbox carries only calls to integrations that still belong to Core.
// Long polling uses the existing agenda transport, without another process.
type callbacks struct {
	ctx      context.Context
	mu       sync.Mutex
	pending  map[string]*callback
	wake     chan struct{}
	sessions map[string]callbackSession
	held     map[string]bool
}

func newCallbacks(ctx context.Context) *callbacks {
	return &callbacks{ctx: ctx, pending: map[string]*callback{}, wake: make(chan struct{}), sessions: map[string]callbackSession{}, held: map[string]bool{}}
}

func callbackEffect(id string) (string, string) {
	id = id[strings.LastIndex(id, "\x00")+1:]
	separator := strings.LastIndex(id, ":")
	if separator < 0 {
		return "", ""
	}
	runID, stage := id[:separator], id[separator+1:]
	switch stage {
	case "answer":
		return runID, "clara-answer"
	case "review":
		return runID, "review-notification"
	case "notify", "todo", "answer-notification":
		return runID, "core-action"
	}
	return "", ""
}

// A reconnect publishes all live Core callbacks before admitting recovery. An
// already saved receipt wins over an old client snapshot of an in-flight call.
func (e *Engine) holdCallbacks(values []any) {
	e.callbacks.mu.Lock()
	defer e.callbacks.mu.Unlock()
	for _, value := range values {
		item := obj(value)
		id := text(item.Get("id"))
		scope := obj(item.Get("scope"))
		runID, kind := callbackEffect(id)
		if kind == "" || scope == nil {
			continue
		}
		scope = scope.Copy()
		scope.Set("established", true)
		e.mu.Lock()
		run, err := e.run(scope.Copy().Merge(newObject("op", "runGet", "id", runID)))
		if err == nil && obj(run) != nil && obj(run).Get("completedAt") != nil {
			e.mu.Unlock()
			continue
		}
		saved, err := e.run(scope.Copy().Merge(newObject("op", "filesRead", "kind", "effects", "id", string(j.Encode([]any{runID, kind})))))
		e.mu.Unlock()
		if err != nil || obj(saved).Get("state") != "returned" {
			e.callbacks.held[id] = true
		}
	}
}

func (c *callbacks) heldRun(scope *Object, id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.heldRunLocked(scope, id)
}
func (c *callbacks) heldRuns(scope *Object) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	seen := map[string]bool{}
	ids := []string{}
	for key := range c.held {
		if strings.HasPrefix(key, executionKey(scope, "")) {
			id, _ := callbackEffect(key)
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	return ids
}
func (c *callbacks) heldRunLocked(scope *Object, id string) bool {
	prefix := executionKey(scope, id+":")
	for key := range c.held {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}
func (c *callbacks) waitHeld(ctx context.Context, scope *Object, id string) error {
	for {
		c.mu.Lock()
		held, wake := c.heldRunLocked(scope, id), c.wake
		c.mu.Unlock()
		if !held {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-wake:
		}
	}
}

func (c *callbacks) start(token string) context.Context {
	c.mu.Lock()
	defer c.mu.Unlock()
	if session, ok := c.sessions[token]; ok {
		return session.ctx
	}
	ctx, cancel := context.WithCancel(c.ctx)
	c.sessions[token] = callbackSession{ctx, cancel}
	return ctx
}

func (c *callbacks) context(token string) context.Context {
	c.mu.Lock()
	defer c.mu.Unlock()
	if session, ok := c.sessions[token]; ok {
		return session.ctx
	}
	ctx, cancel := context.WithCancel(c.ctx)
	cancel()
	return ctx
}

func (c *callbacks) signal() { close(c.wake); c.wake = make(chan struct{}) }

func (c *callbacks) action(scope *Object) action {
	return func(ctx context.Context, id, kind string, input *Object) (any, error) {
		key := executionKey(scope, id)
		c.mu.Lock()
		current := c.pending[key]
		if current == nil {
			context := newObject()
			for _, key := range []string{"directory", "handle", "userId", "calendarConfig", "callbackScope", "now"} {
				if scope.Has(key) {
					context.Set(key, scope.Get(key))
				}
			}
			current = &callback{ctx: ctx, done: make(chan struct{}), request: newObject("id", key, "kind", kind, "input", input, "scope", context)}
			c.pending[key] = current
			c.signal()
		}
		c.mu.Unlock()
		defer func() {
			c.mu.Lock()
			if c.pending[key] == current {
				delete(c.pending, key)
			}
			c.mu.Unlock()
		}()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-current.done:
			return current.value, current.err
		}
	}
}

func (c *callbacks) poll(ctx context.Context, token string) []any {
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	for {
		c.mu.Lock()
		items := []any{}
		for _, pending := range c.pending {
			if !pending.sent && obj(pending.request.Get("scope")).Get("callbackScope") == token {
				select {
				case <-pending.done:
				default:
					pending.sent = true
					items = append(items, pending.request)
				}
			}
		}
		wake := c.wake
		c.mu.Unlock()
		if len(items) > 0 {
			return items
		}
		select {
		case <-ctx.Done():
			return items
		case <-timer.C:
			return items
		case <-wake:
		}
	}
}

func (c *callbacks) returned(q *Object) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.held, text(q.Get("id")))
	c.signal()
	if pending := c.pending[text(q.Get("id"))]; pending != nil {
		select {
		case <-pending.done:
			return
		default:
		}
		pending.value = q.Get("value")
		if message := text(q.Get("error")); message != "" {
			pending.err = errors.New(message)
		}
		close(pending.done)
	}
}

func (c *callbacks) stop(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if session, ok := c.sessions[token]; ok {
		session.cancel()
		delete(c.sessions, token)
	}
	c.signal()
}

func (e *Engine) Shutdown() {
	e.stop()
	e.runtimeMu.Lock()
	if e.runtime != nil {
		e.runtime.Stop()
	}
	e.runtimeMu.Unlock()
	e.callbacks.mu.Lock()
	for key, session := range e.callbacks.sessions {
		session.cancel()
		delete(e.callbacks.sessions, key)
	}
	e.callbacks.signal()
	e.callbacks.mu.Unlock()
}

func (e *Engine) executionDispatch(q *Object) <-chan []byte {
	result := make(chan []byte, 1)
	ctx := e.ctx
	op := strings.TrimPrefix(text(q.Get("op")), "execution")
	if len(arr(q.Get("heldCallbacks"))) > 0 {
		e.holdCallbacks(arr(q.Get("heldCallbacks")))
	}
	switch op {
	case "Evaluate", "Approve", "Resume", "Runtime":
		ctx = e.callbacks.start(text(q.Get("callbackScope")))
	case "Callbacks":
		ctx = e.callbacks.context(text(q.Get("callbackScope")))
	}
	var runtime *runtime
	var admissionErr error
	if op == "Runtime" {
		e.runtimeMu.Lock()
		if e.runtime != nil {
			admissionErr = errors.New("Automation runtime is already running")
		} else {
			runtime = newRuntime(e, q, ctx)
			e.runtime = runtime
		}
		e.runtimeMu.Unlock()
	}
	go func() {
		var value any
		var err error
		switch op {
		case "Callbacks":
			value = e.callbacks.poll(ctx, text(q.Get("callbackScope")))
		case "Return":
			q.Set("established", true)
			e.callbacks.mu.Lock()
			if pending := e.callbacks.pending[text(q.Get("id"))]; pending != nil {
				ctx = pending.ctx
			}
			e.callbacks.mu.Unlock()
			err = e.executor.returned(ctx, q)
			if err == nil {
				e.callbacks.returned(q)
			}
		case "Stop":
			e.callbacks.stop(text(q.Get("callbackScope")))
		case "Cancel":
			value, err = e.executor.Cancel(q, text(q.Get("id")), text(q.Get("actor")))
		case "Evaluate":
			value, err = e.executor.Evaluate(ctx, q, obj(q.Get("event")), e.callbacks.action(q))
		case "Approve", "Resume":
			value, err = e.executor.Approve(ctx, q, text(q.Get("id")), text(q.Get("actor")), q.Get("op") == "executionResume", e.callbacks.action(q))
		case "Runtime":
			if admissionErr != nil {
				err = admissionErr
			} else {
				runtime.run()
				e.runtimeMu.Lock()
				if e.runtime == runtime {
					e.runtime = nil
				}
				e.runtimeMu.Unlock()
			}
		case "RuntimeStop", "Wake":
			e.runtimeMu.Lock()
			runtime := e.runtime
			if runtime != nil {
				if op == "Wake" {
					runtime.Wake(boolean(q.Get("schedule")))
				} else {
					runtime.Stop()
				}
			}
			e.runtimeMu.Unlock()
			if runtime != nil && op == "RuntimeStop" {
				<-runtime.done
			}
		default:
			err = errors.New("Unknown automation execution operation")
		}
		result <- e.reply(value, err, nil)
	}()
	return result
}
