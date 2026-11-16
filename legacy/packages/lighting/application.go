package lighting

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Application composes the existing library and physical controller in their
// retained host. Replacing a caller needs no second worker, playback observer or
// replayed hardware command.
type Application struct {
	libraryMu  sync.Mutex
	library    *Library
	controller *Controller
	mu         sync.Mutex
	startup    context.Context
	cancel     context.CancelFunc
	tail       chan struct{}
	order      float64
	closed     bool
}

func NewApplication(root context.Context, directory, address string) *Application {
	if address == "" {
		address = "127.0.0.1:6742"
	}
	startup, cancel := context.WithCancel(root)
	tail := make(chan struct{})
	close(tail)
	return &Application{library: NewLibrary(directory, nil), controller: NewController(root, address), startup: startup, cancel: cancel, tail: tail}
}

func (a *Application) enqueue() (<-chan struct{}, chan struct{}, float64, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return nil, nil, 0, errors.New("LED controller is shutting down")
	}
	before, after := a.tail, make(chan struct{})
	a.tail = after
	a.order++
	return before, after, a.order, nil
}

func (a *Application) withLibrary(work func(*Library) (any, error)) (any, error) {
	a.libraryMu.Lock()
	defer a.libraryMu.Unlock()
	return work(a.library)
}

// Status and library reads never wait behind a blocked SDK mutation. Validation
// appends physical commands in order while holding the short library lock.
func (a *Application) Call(ctx context.Context, method string, value any) (result any, err error) {
	defer func() {
		if failure := recover(); failure != nil {
			if input, ok := failure.(inputError); ok {
				err = input
			} else {
				panic(failure)
			}
		}
	}()
	switch method {
	case "list":
		return a.withLibrary(func(l *Library) (any, error) { return l.List() })
	case "get":
		return a.withLibrary(func(l *Library) (any, error) { return l.Get(text(value)) })
	case "save":
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		plan, err := a.withLibrary(func(l *Library) (any, error) { return l.Prepare(value) })
		if err != nil {
			return nil, err
		}
		accepted := false
		for {
			result, err := a.withLibrary(func(l *Library) (any, error) {
				result, published, err := l.Publish(object(plan))
				accepted = accepted || published
				return result, err
			})
			var invalid inputError
			if err == nil || !accepted || errors.As(err, &invalid) {
				return result, err
			}
			// Retry the same prepared bytes after acceptance, even if its caller
			// has detached. Other reads/commands can still use the owner.
			time.Sleep(250 * time.Millisecond)
		}
	case "status":
		return a.controller.Status(context.WithoutCancel(ctx)), nil
	}
	if method != "control" && method != "set" && method != "playNamed" && method != "stop" {
		return nil, errors.New("Unknown lighting effect")
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, errors.New("LED controller is shutting down")
	}
	if method == "stop" {
		a.cancel()
		a.startup, a.cancel = context.WithCancel(a.controller.root)
	}
	startup := a.startup
	a.mu.Unlock()
	active, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(startup, cancel)
	defer stop()
	defer cancel()
	if startup.Err() != nil {
		cancel()
	}
	compiled := j.New("action", "stop")
	var before <-chan struct{}
	var after chan struct{}
	var order float64
	_, err = a.withLibrary(func(l *Library) (any, error) {
		if active.Err() != nil {
			return nil, active.Err()
		}
		if method != "stop" {
			mode := method
			if mode == "playNamed" {
				mode = "named"
			}
			compiled, err = compile(j.New("mode", mode, "value", value), l)
			if err != nil {
				return nil, err
			}
		}
		if compiled.Get("action") != "status" {
			before, after, order, err = a.enqueue()
		}
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	if after != nil {
		defer close(after)
		<-before
		a.mu.Lock()
		closed := a.closed
		a.mu.Unlock()
		if closed {
			return nil, errors.New("LED controller is shutting down")
		}
	}
	switch compiled.Get("action") {
	case "status":
		result = a.controller.Status(ctx)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	case "stop":
		result, err = a.controller.Stop(order)
	default:
		if active.Err() != nil {
			return nil, active.Err()
		}
		id := fmt.Sprintf("lighting:%g", order)
		var plan *j.Object
		plan, err = a.controller.Prepare(active, id, order, compiled)
		if err == nil {
			result, err = a.controller.Commit(active, plan)
		}
		if err != nil {
			a.controller.Discard(id)
		}
	}
	if method == "control" && err == nil {
		result = j.New("state", result, "kind", compiled.Get("kind"), "controls", compiled.Get("controls"))
	}
	return result, err
}

func (a *Application) Shutdown() {
	a.mu.Lock()
	a.closed = true
	a.cancel()
	tail := a.tail
	a.mu.Unlock()
	a.controller.Shutdown()
	<-tail
}
