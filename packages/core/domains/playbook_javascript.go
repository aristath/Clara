package domains

import (
	"context"
	"errors"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	javascript "github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Keep the VM with the existing physical-call owner. Core may replace its
// observers and native callbacks without replaying ordinary JavaScript effects.
func (s *playbookScript) worker(parent context.Context, request *j.Object) (string, error) {
	x := s.a.p.x
	ctx, cancel := context.WithCancelCause(parent)
	var callbacks sync.WaitGroup
	defer func() { cancel(conversations.ErrJobDetached); callbacks.Wait() }()
	executable, err := os.Executable()
	if err != nil {
		return "", err
	}
	job := j.New("id", s.frame.Get("callId"), "direct", true, "owner", s.a.owner)
	id := x.providerID(job, "playbook-javascript")
	transport := x.host.ObservationContext()
	control := func(ctx context.Context, frame *j.Object) (any, error) {
		for {
			if transport.Err() != nil || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				return nil, conversations.ErrJobDetached
			}
			reply, err := x.providerRequest(transport, s.a.p.user, j.New("command", "control", "id", id, "control", frame))
			if err == nil {
				if reply.Get("status") == "missing" {
					return nil, &conversations.JobOutcomeUnknown{Err: errors.New("JavaScript process is unavailable; execution was not replayed")}
				}
				return reply.Get("controlValue"), nil
			}
			var unknown *conversations.JobOutcomeUnknown
			if errors.As(err, &unknown) {
				return nil, err
			}
			if executionPause(transport, 250*time.Millisecond, nil) != nil {
				return nil, conversations.ErrJobDetached
			}
		}
	}
	active := map[string]context.CancelCauseFunc{}
	observed, cancelled := false, false
	var publicationFailure error
	for {
		if transport.Err() != nil || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			return "", conversations.ErrJobDetached
		}
		s.a.mu.Lock()
		offset := int(contextNumber(s.frame.Get("scriptOffset")))
		s.a.mu.Unlock()
		command := "status"
		if observed && ctx.Err() != nil && !cancelled {
			command = "cancel"
		}
		observation := j.New("command", command, "id", id, "after", offset, "consumed", offset)
		reply, err := x.providerRequest(transport, s.a.p.user, observation)
		if err == nil && command == "cancel" {
			cancelled = true
		}
		if err == nil && reply.Get("status") == "missing" {
			if observed {
				return "", &conversations.JobOutcomeUnknown{Err: errors.New("JavaScript process is unavailable; execution was not replayed")}
			}
			if ctx.Err() != nil {
				return "", context.Cause(ctx)
			}
			observation.Merge(j.New("command", "start", "input", j.New("operation", "tool-effect", "job", job,
				"effect", j.New("kind", "playbook-javascript", "executable", executable, "request", request))))
			reply, err = x.providerRequest(transport, s.a.p.user, observation)
		}
		if err == nil {
			observed = true
			for _, raw := range values(reply.Get("pending")) {
				metadata, err := javascript.ReadWorkerFrame(stringValue(raw))
				if err != nil {
					return "", err
				}
				callID := stringValue(metadata.Get("id"))
				if cancel := active[callID]; cancel != nil {
					if metadata.Get("cancelled") == true {
						cancel(context.Canceled)
					}
					continue
				}
				callbackCtx, stop := context.WithCancelCause(ctx)
				active[callID] = stop
				if metadata.Get("cancelled") == true {
					stop(context.Canceled)
				}
				callbacks.Add(1)
				go func() {
					defer callbacks.Done()
					defer stop(nil)
					preparationFailed := false
					call := javascript.Call{ID: callID, Method: stringValue(metadata.Get("method")), Recoverable: metadata.Get("recoverable") == true}
					call.Prepare = func(ctx context.Context) (javascript.Arguments, error) {
						value, err := control(ctx, j.New("type", "prepare", "id", callID))
						if err != nil {
							return javascript.Arguments{}, err
						}
						frame, err := javascript.ReadWorkerFrame(stringValue(value))
						if err != nil {
							return javascript.Arguments{}, err
						}
						if failure := objectValue(frame.Get("failure")); failure != nil {
							preparationFailed = true
							return javascript.Arguments{}, invocationFailure(failure)
						}
						data := objectValue(frame.Get("arguments"))
						args := javascript.Arguments{Args: values(data.Get("args")), Env: map[string]any{}}
						for _, key := range objectValue(data.Get("env")).Keys() {
							args.Env[key] = objectValue(data.Get("env")).Get(key)
						}
						for _, path := range values(data.Get("missing")) {
							args.Missing = append(args.Missing, values(path))
						}
						for _, value := range values(data.Get("context")) {
							entry := objectValue(value)
							item := javascript.ContextEntry{Key: stringValue(entry.Get("key"))}
							if text, ok := entry.Get("value").(string); ok {
								item.Value = &text
							}
							args.Context = append(args.Context, item)
						}
						return args, nil
					}
					var value any
					var err error
					if call.Method == "spawn" {
						var args javascript.Arguments
						args, err = call.Prepare(callbackCtx)
						if err == nil {
							request := objectValue(args.Args[0])
							command := process.Command{File: stringValue(request.Get("file")), Cwd: stringValue(request.Get("cwd")), Env: map[string]any{},
								ReplaceEnv: request.Get("replaceEnv") == true, OwnDescendantSessions: request.Get("ownDescendantSessions") == true, MaxBuffer: int(contextNumber(request.Get("maxBuffer"))), Timeout: time.Duration(contextNumber(request.Get("timeoutMs")) * float64(time.Millisecond))}
							for _, arg := range values(request.Get("args")) {
								command.Args = append(command.Args, stringValue(arg))
							}
							for _, key := range objectValue(request.Get("env")).Keys() {
								command.Env[key] = objectValue(request.Get("env")).Get(key)
							}
							sequence, _ := strconv.Atoi(strings.TrimPrefix(callID, "spawn:"))
							var output process.Output
							output, err = s.a.spawn(callbackCtx, s.frame, sequence, command)
							value = wireObject(output)
						}
					} else {
						value, err = s.callback(callbackCtx, call)
					}
					if errors.Is(err, conversations.ErrJobDetached) {
						return
					}
					result := j.New("type", "return", "id", callID, "value", value, "failure", javascript.WorkerFailure(err), "preparationFailed", preparationFailed)
					if err == nil && call.Method != "spawn" {
						s.mu.Lock()
						result.Set("output", s.state.Get(callID))
						s.mu.Unlock()
					}
					if _, err := control(callbackCtx, j.New("type", "return", "id", callID, "data", javascript.WorkerFrame(result))); err != nil && !errors.Is(err, conversations.ErrJobDetached) {
						cancel(err)
					}
				}()
			}
			progress := objectValue(reply.Get("progress"))
			for _, value := range values(progress.Get("events")) {
				frame, err := javascript.ReadWorkerFrame(stringValue(objectValue(value).Get("data")))
				if err != nil {
					return "", err
				}
				text := stringValue(frame.Get("text"))
				if frame.Get("stream") == "console" {
					if publicationFailure == nil {
						publicationFailure = s.emit(j.New("type", "node:token", "id", s.step.Get("id"), "text", text))
						if publicationFailure != nil {
							cancel(publicationFailure)
						}
					}
				} else {
					log.Print(text)
				}
				offset++
				s.a.mu.Lock()
				s.frame.Set("scriptOffset", offset)
				err = x.retainInvocationFrame(transport, s.a.p.user, s.frame)
				s.a.mu.Unlock()
				if err != nil {
					return "", err
				}
			}
			if progress.Get("more") == true {
				continue
			}
			if reply.Get("status") == "done" {
				callbacks.Wait()
				s.a.mu.Lock()
				s.frame.Set("physicalReply", reply)
				s.frame.Set("physical", j.New("id", id, "receipt", reply.Get("receipt")))
				err = x.retainInvocationFrame(transport, s.a.p.user, s.frame)
				s.a.mu.Unlock()
				if err != nil {
					return "", err
				}
				if publicationFailure != nil {
					return "", publicationFailure
				}
				value, err := providerOutcome(reply)
				if err != nil {
					return "", err
				}
				result, err := javascript.ReadWorkerFrame(stringValue(value))
				if err != nil {
					return "", err
				}
				if failure := objectValue(result.Get("failure")); failure != nil {
					return "", invocationFailure(failure)
				}
				return stringValue(result.Get("output")), nil
			}
		}
		var unknown *conversations.JobOutcomeUnknown
		if errors.As(err, &unknown) {
			return "", err
		}
		if err := executionPause(transport, 25*time.Millisecond, nil); err != nil {
			return "", err
		}
	}
}
