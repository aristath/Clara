package lighting

import (
	"context"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"sync"
	"syscall"
)

func target(value any) string {
	if value == nil {
		return "all"
	}
	s := text(value)
	if s != "all" && s != "top" && s != "bottom" {
		fail("target must be all, top or bottom")
	}
	return s
}
func setAnimation(input *j.Object) *j.Object {
	t := target(input.Get("target"))
	if input.Has("color") == input.Has("colors") {
		fail("Supply exactly one of color or colors")
	}
	if input.Has("colors") && t != "all" {
		fail("Use color for a single fan; colors addresses all 24 LEDs")
	}
	var colors Frame
	if input.Has("colors") {
		colors = expandColors(input.Get("colors"))
	} else {
		colors = expandColors([]any{hexColor(input.Get("color"))})
	}
	animation := parseAnimation(j.New("name", "transition", "description", "Direct LED color transition", "repeat", 1, "steps", []any{j.New("colors", frameValue(colors), "fade_ms", duration(input, "transition_ms"), "easing", easing(input, "easing"))}))
	return j.New("action", "play", "kind", "set", "target", t, "animation", animation.value())
}
func compile(q *j.Object, library *Library) (*j.Object, error) {
	input := object(q.Get("value"))
	switch q.Get("mode") {
	case "set":
		return setAnimation(input), nil
	case "named":
		if input.Has("name") == input.Has("steps") {
			fail("Supply exactly one of name or steps")
		}
		var value *j.Object
		if input.Has("name") {
			var err error
			value, err = library.Get(text(input.Get("name")))
			if err != nil {
				return nil, err
			}
		} else {
			value = j.New("name", "custom", "description", "Unsaved LED animation", "steps", input.Get("steps"), "repeat", 1)
		}
		value = value.Copy()
		if input.Has("repeat") {
			value.Set("repeat", input.Get("repeat"))
		}
		return j.New("action", "play", "kind", "play", "target", "all", "animation", parseAnimation(value).value()), nil
	case "control":
		for _, key := range input.Keys() {
			switch key {
			case "animation", "color", "colors", "target", "transition_ms", "easing", "action":
			default:
				fail("Unknown lighting option")
			}
		}
		writes := 0
		for _, key := range []string{"animation", "color", "colors"} {
			if input.Has(key) {
				writes++
			}
		}
		if writes > 1 || (input.Has("action") && writes > 0) {
			fail("Supply one of animation, color, colors, or action")
		}
		if input.Has("animation") {
			if input.Has("transition_ms") || input.Has("easing") {
				fail("transition_ms and easing apply to direct colors; animation timing uses animation.rate")
			}
			a, controls := controlledAnimation(input.Get("animation"))
			return j.New("action", "play", "kind", "animation", "target", target(input.Get("target")), "animation", a.value(), "controls", controls), nil
		}
		if writes > 0 {
			return setAnimation(input), nil
		}
		if input.Has("target") || input.Has("transition_ms") || input.Has("easing") {
			fail("target, transition_ms and easing require a color or animation")
		}
		if !input.Has("action") || input.Get("action") == "status" {
			return j.New("action", "status", "kind", "status"), nil
		}
		if input.Get("action") == "stop" {
			return j.New("action", "stop", "kind", "stop"), nil
		}
		if input.Get("action") == "off" {
			result := setAnimation(j.New("color", "000000"))
			result.Set("kind", "off")
			return result, nil
		}
		fail("action must be status, stop, or off")
	}
	return nil, fmt.Errorf("Unknown lighting compilation")
}

type Engine struct {
	root       context.Context
	mu         sync.Mutex
	controller *Controller
	saves      sync.Mutex
}

func NewEngine(ctx context.Context) *Engine { return &Engine{root: ctx} }
func (e *Engine) owner(q *j.Object) (*Controller, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	address := text(q.Get("address"))
	if address == "" {
		address = "127.0.0.1:6742"
	}
	if e.controller == nil {
		e.controller = NewController(e.root, address)
	} else if e.controller.address != address {
		return nil, fmt.Errorf("Lighting worker belongs to another SDK endpoint")
	}
	return e.controller, nil
}
func (e *Engine) Shutdown() {
	e.mu.Lock()
	c := e.controller
	e.mu.Unlock()
	if c != nil {
		c.Shutdown()
	}
}
func (e *Engine) Run(ctx context.Context, q *j.Object) (reply *j.Object) {
	reply = j.New("worker", os.Getpid())
	library := NewLibrary(text(q.Get("directory")), object(q.Get("state")))
	defer func() {
		if library.State != nil {
			reply.Set("state", library.State)
		}
		e.mu.Lock()
		c := e.controller
		e.mu.Unlock()
		if c != nil {
			reply.Set("controller", c.State())
		}
		if p := recover(); p != nil {
			if err, ok := p.(inputError); ok {
				setError(reply, err)
			} else {
				panic(p)
			}
		}
	}()
	var result any
	var err error
	switch q.Get("op") {
	case "compile":
		result, err = compile(q, library)
	case "list":
		result, err = library.List()
	case "get":
		result, err = library.Get(text(q.Get("name")))
	case "prepare-save":
		result, err = library.Prepare(q.Get("value"))
	case "publish":
		e.saves.Lock()
		var published bool
		result, published, err = library.Publish(object(q.Get("plan")))
		e.saves.Unlock()
		if published {
			reply.Set("published", true)
		}
	case "shutdown":
		e.Shutdown()
	default:
		var c *Controller
		c, err = e.owner(q)
		if err != nil {
			break
		}
		switch q.Get("op") {
		case "prepare":
			result, err = c.Prepare(ctx, text(q.Get("commandId")), number(q.Get("order")), object(q.Get("compiled")))
		case "play":
			result, err = c.Commit(ctx, object(q.Get("plan")))
			if err == nil {
				reply.Set("accepted", true)
			}
		case "wait":
			result, err = c.Wait(ctx, object(q.Get("plan")))
		case "status":
			if plan := object(q.Get("resume")); plan != nil {
				_, _ = c.Commit(ctx, plan)
			}
			result = c.Status(ctx)
		case "stop":
			result, err = c.Stop(number(q.Get("order")))
		case "discard":
			c.Discard(text(q.Get("commandId")))
		default:
			err = inputError("Unknown lighting operation")
		}
	}
	if err != nil {
		setError(reply, err)
	}
	reply.Set("result", result)
	return reply
}
func setError(reply *j.Object, err error) {
	reply.Set("error", err.Error())
	var input inputError
	if !errors.As(err, &input) {
		reply.Set("retryable", true)
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		reply.Set("errno", -int(errno))
	}
}

type Server struct {
	engine *Engine
	ctx    context.Context
	mu     sync.Mutex
	jobs   map[string]context.CancelFunc
}

func NewServer(ctx context.Context) *Server {
	return &Server{engine: NewEngine(ctx), ctx: ctx, jobs: map[string]context.CancelFunc{}}
}
func (s *Server) Shutdown() { s.engine.Shutdown() }
func (s *Server) Accept(data []byte) func() []byte {
	value, err := j.Decode(data)
	envelope := object(value)
	q := object(envelope.Get("request"))
	id := envelope.Get("id")
	respond := func(reply *j.Object) []byte {
		safe, numbers := j.EncodeSpecialNumbers(reply)
		object(safe).Set("numbers", numbers)
		return j.Encode(j.New("id", id, "reply", j.New("value", safe)))
	}
	if err != nil || q == nil {
		return func() []byte { return respond(j.New("error", "Invalid lighting request")) }
	}
	restored, err := j.DecodeSpecialNumbers(q, array(q.Get("numbers")))
	if err != nil {
		return func() []byte { return respond(j.New("error", err.Error())) }
	}
	q = object(restored)
	requestID := text(q.Get("requestId"))
	s.mu.Lock()
	if q.Get("op") == "cancel" {
		if cancel := s.jobs[requestID]; cancel != nil {
			cancel()
		}
		s.mu.Unlock()
		return func() []byte { return respond(j.New("result", nil)) }
	}
	ctx, cancel := context.WithCancel(s.ctx)
	if requestID != "" {
		s.jobs[requestID] = cancel
	}
	s.mu.Unlock()
	return func() []byte {
		defer cancel()
		defer func() { s.mu.Lock(); delete(s.jobs, requestID); s.mu.Unlock() }()
		return respond(s.engine.Run(ctx, q))
	}
}
