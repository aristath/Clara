package response

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"math"
	"net/http"
	"regexp"
	"sort"
	"sync"
	"time"
)

var numberPrefix = regexp.MustCompile(`^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`)

type Emit func(*Object) error
type Callback func(*Object) (*Object, error)

func projectMessages(plan, messages []any) []any {
	out := make([]any, 0, len(plan))
	for _, v := range plan {
		item := obj(v)
		if item.Has("message") {
			out = append(out, item.Get("message"))
			continue
		}
		i := int(num(item.Get("index")))
		m := obj(messages[i])
		if truth(item.Get("withoutCalls")) {
			m = m.Without("tool_calls")
		}
		out = append(out, m)
	}
	return out
}
func NormalizeRequest(params *Object) *Object {
	out := j.Clone(params).(*Object)
	messages := arr(out.Get("messages"))
	out.Set("messages", projectMessages(History(messages), messages))
	out.Set("stream", true)
	return out
}
func fallbackRequest(request *Object) bool {
	messages := arr(request.Get("messages"))
	plan := SystemFallback(messages)
	if plan == nil {
		return false
	}
	request.Set("messages", projectMessages(plan, messages))
	return true
}
func limit(options *Object, key string, fallback int) int {
	if options.Get(key) == nil {
		return fallback
	}
	n := num(options.Get(key))
	if !finite(n) || n >= float64(math.MaxInt) {
		return fallback
	}
	return int(max(0, math.Floor(n)))
}

// Execute owns one logical invocation. Only explicit provider/repetition policy
// retries it; replacing the pipe/process never retries uncertain work.
func Execute(ctx context.Context, input *Object, emit Emit, callback Callback) error {
	send := emit
	var output sync.Mutex
	emit = func(event *Object) error { output.Lock(); defer output.Unlock(); return send(event) }
	client := Client(obj(input.Get("client")))
	defer client.HTTP.CloseIdleConnections()
	options := obj(input.Get("options"))
	protected := truth(input.Get("protected"))
	original := obj(input.Get("params"))
	if original == nil {
		return errors.New("Model request body is missing")
	}
	if protected {
		original = NormalizeRequest(original)
	}
	request := j.Clone(original).(*Object)
	fallbackUsed := false
	for attempt := 0; ; {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		var detection *Object
		received := false
		err := func() error {
			attemptCtx, cancel := context.WithCancelCause(ctx)
			defer cancel(nil)
			guard := newRequestGuard(options)
			warning := func() error {
				guard.mu.Lock()
				hit := guard.hit
				report := guard.log && hit != nil && !guard.warned
				if report {
					guard.warned = true
				}
				guard.mu.Unlock()
				if report {
					return emit(New("type", "warning", "error", errorValue(loopFailure(hit))))
				}
				return nil
			}
			if protected {
				stopGuard := guard.watch(attemptCtx, cancel, warning)
				defer stopGuard()
			}
			rateLimit := obj(options.Get("rateLimit"))
			retries := limit(options, "maxRetries", 2)
			if protected {
				retries = limit(rateLimit, "maxRetries", 8)
			}
			var response *http.Response
			for retry := 0; ; retry++ {
				if err := attemptCtx.Err(); err != nil {
					return context.Cause(attemptCtx)
				}
				body, err := WithTemplates(request, text(input.Get("templateDirectory")))
				if err != nil {
					return err
				}
				request, err = BudgetRequest(attemptCtx, obj(input.Get("client")), body, input.Get("contextWindow"))
				if err != nil {
					return err
				}
				if truth(options.Get("onRequest")) {
					ack, err := callback(New("type", "request", "request", request))
					if err != nil {
						return err
					}
					if ack.Has("request") {
						request = obj(ack.Get("request"))
					}
				}
				body, err = WithTemplates(request, text(input.Get("templateDirectory")))
				if err != nil {
					return err
				}
				response, err = client.request(attemptCtx, "POST", "/chat/completions", body, obj(options.Get("requestHeaders")))
				if err == nil && response.StatusCode >= 200 && response.StatusCode < 300 {
					break
				}
				var headers http.Header
				status := 0
				if response != nil {
					status = response.StatusCode
					headers = response.Header
					_, err = readJSON(response)
				}
				if attemptCtx.Err() != nil {
					return context.Cause(attemptCtx)
				}
				should := retryable(status, headers)
				if protected {
					should = status == 429
				} else if status == 0 {
					should = true
				}
				if !should || retry >= retries {
					return err
				}
				if err := sleepContext(attemptCtx, retryDelay(headers, retry, protected)); err != nil {
					return err
				}
			}
			if !truth(request.Get("stream")) {
				value, err := readJSON(response)
				if err != nil {
					return err
				}
				return emit(New("type", "result", "result", value))
			}
			defer response.Body.Close()
			err := ReadSSE(attemptCtx, response.Body, func(chunk *Object) error {
				received = true
				if protected {
					guard.feed(chunk)
					detection = guard.scan(true)
					if err := warning(); err != nil {
						return err
					}
					if detection != nil && options.Get("action") != "log" {
						return loopFailure(detection)
					}
				}
				return emit(New("type", "chunk", "chunk", chunk))
			})
			if protected {
				detection = guard.scan(false)
				if err := warning(); err != nil {
					return err
				}
				if detection != nil && options.Get("action") != "log" {
					return loopFailure(detection)
				}
			}
			if ctx.Err() != nil {
				return context.Cause(ctx)
			}
			return err
		}()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		if !protected {
			return err
		}
		if detection == nil {
			if !received && !fallbackUsed && obj(request.Get("chat_template_kwargs")).Get("clara_context_authoritative") != true && RejectsSystem(errorValue(err)) && fallbackRequest(request) {
				fallbackUsed = true
				continue
			}
			return err
		}
		if options.Get("action") == "log" {
			return err
		}
		willRetry := attempt < limit(options, "maxRetries", 30)
		if truth(options.Get("onLoopDetected")) {
			if _, failure := callback(New("type", "loop", "detection", detection, "attempt", attempt, "willRetry", willRetry)); failure != nil {
				return failure
			}
		}
		if !willRetry {
			return err
		}
		request = NormalizeRequest(original)
		if seed, ok := original.Get("seed").(float64); ok {
			request.Set("seed", math.Mod(seed+float64(attempt)+1, 2147483647))
		}
		if fallbackUsed {
			fallbackRequest(request)
		}
		attempt++
	}
}

type LoopError struct{ Detection *Object }

func (e *LoopError) Error() string {
	return fmt.Sprintf("LLM output loop detected: exact block repeated %v times (%v byte period)", e.Detection.Get("repeats"), e.Detection.Get("period"))
}
func loopFailure(detection *Object) error { return &LoopError{detection} }

type requestGuard struct {
	mu                    sync.Mutex
	config                *Object
	choices               map[float64]*Guard
	hit                   *Object
	log, disabled, warned bool
}

func newRequestGuard(options *Object) *requestGuard {
	return &requestGuard{config: GuardConfig(obj(options.Get("loopGuard"))), choices: map[float64]*Guard{}, log: options.Get("action") == "log", disabled: options.Get("loopGuard") == false}
}
func (g *requestGuard) feed(chunk *Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.disabled {
		return
	}
	for _, raw := range arr(chunk.Get("choices")) {
		choice := obj(raw)
		index := num(choice.Get("index"))
		if !finite(index) {
			index = 0
		}
		guard := g.choices[index]
		if guard == nil {
			guard = &Guard{config: g.config}
			g.choices[index] = guard
		}
		delta := obj(choice.Get("delta"))
		parts := []string{text(Delta(delta, true).Get("reasoning")), text(delta.Get("content"))}
		if truth(delta.Get("tool_calls")) {
			parts = append(parts, js(delta.Get("tool_calls")))
		}
		for _, part := range parts {
			window := int(num(g.config.Get("windowBytes")))
			if len(part) >= window {
				guard.buffer = append(guard.buffer[:0], part[len(part)-window:]...)
			} else {
				drop := max(0, len(guard.buffer)+len(part)-window)
				guard.buffer = append(guard.buffer[:0], guard.buffer[drop:]...)
				guard.buffer = append(guard.buffer, part...)
			}
		}
	}
}
func (g *requestGuard) scan(fast bool) *Object {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.hit != nil {
		return g.hit
	}
	indices := make([]float64, 0, len(g.choices))
	for index := range g.choices {
		indices = append(indices, index)
	}
	sort.Float64s(indices)
	for _, index := range indices {
		guard := g.choices[index]
		scan := *guard
		if fast && num(g.config.Get("checkIntervalMs")) > 0 && len(scan.buffer) > 4096 {
			scan.buffer = scan.buffer[len(scan.buffer)-4096:]
		}
		if hit := obj(scan.Scan()); hit != nil {
			g.hit = hit
			return hit
		}
	}
	return nil
}
func (g *requestGuard) watch(ctx context.Context, cancel context.CancelCauseFunc, warning func() error) func() {
	interval := milliseconds(num(g.config.Get("checkIntervalMs")))
	if g.disabled || interval <= 0 {
		return func() {}
	}
	stop := make(chan struct{})
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		timer := time.NewTicker(interval)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stop:
				return
			case <-timer.C:
				if hit := g.scan(false); hit != nil {
					if g.log {
						_ = warning()
					} else {
						cancel(loopFailure(hit))
					}
					return
				}
			}
		}
	}()
	return func() { close(stop); <-ended }
}

// ServeRequest is a private request/ack pipe, not a restartable work queue.
func ServeRequest(ctx context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	lines := make(chan *Object)
	go func() {
		defer close(lines)
		reader := bufio.NewReader(input)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 {
				value, failure := j.Decode(line)
				if failure != nil {
					cancel(failure)
					return
				}
				select {
				case lines <- obj(value):
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				cancel(io.ErrUnexpectedEOF)
				return
			}
		}
	}()
	var initial *Object
	select {
	case initial = <-lines:
		if initial == nil {
			return errors.New("Native model request is missing")
		}
	case <-ctx.Done():
		return context.Cause(ctx)
	}
	emit := func(event *Object) error {
		_, err := output.Write(append(j.Encode(event), '\n'))
		if err != nil {
			cancel(err)
		}
		return err
	}
	callback := func(event *Object) (*Object, error) {
		if err := emit(event); err != nil {
			return nil, err
		}
		select {
		case ack, ok := <-lines:
			if !ok {
				return nil, io.ErrUnexpectedEOF
			}
			if ack.Get("type") != "ack" {
				return nil, errors.New("Expected model callback acknowledgement")
			}
			return ack, nil
		case <-ctx.Done():
			return nil, context.Cause(ctx)
		}
	}
	run := Execute
	switch initial.Get("mode") {
	case "completion":
		run = ExecuteCompletion
	case "agent":
		run = ExecuteAgent
	case "chat":
		run = ExecuteChat
	}
	if err := run(ctx, initial, emit, callback); err != nil {
		return emit(New("type", "error", "error", errorValue(err)))
	}
	return emit(New("type", "done"))
}
