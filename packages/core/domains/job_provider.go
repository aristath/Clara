package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

type executionRuntime struct {
	handler *Handler
	host    *conversations.JobHost
	node    string
	// Native requests survive a physical provider replacement in this Go process.
	nativeModels sync.RWMutex
	stopped      atomic.Bool
	started      sync.Once
}

func (x *executionRuntime) providerID(job *j.Object, operation string) string {
	return "job:" + x.handler.root + ":" + stringValue(job.Get("id")) + ":" + operation
}

func (x *executionRuntime) providerRequest(ctx context.Context, user string, args *j.Object) (*j.Object, error) {
	safe, numbers := j.EncodeSpecialNumbers(args.Copy().Merge(j.New("host", x.node)))
	safe.(*j.Object).Set("numbers", numbers)
	value, err := x.handler.callback(ctx, "jobProvider", user, safe)
	if err != nil {
		return nil, err
	}
	reply, ok := value.(*j.Object)
	if !ok {
		return nil, errors.New("Physical invocation observation is unavailable")
	}
	if numbers, ok := reply.Get("numbers").([]any); ok {
		if _, err := j.DecodeSpecialNumbers(reply, numbers); err != nil {
			return nil, err
		}
		reply.Del("numbers")
	}
	if reply.Get("host") != x.node || reply.Get("status") == "replaced" {
		return nil, &conversations.JobOutcomeUnknown{Err: errors.New("Physical provider host was replaced; inspect the original action before repeating it")}
	}
	return reply, nil
}

func executionPause(ctx context.Context, delay time.Duration, cancelled <-chan struct{}) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return conversations.ErrJobDetached
	case <-cancelled:
		return nil
	case <-timer.C:
		return nil
	}
}

// A cancelled HTTP observation never cancels a physical invocation. Explicit job
// cancellation uses its stable handle and keeps observing its actual outcome.
func (x *executionRuntime) waitProvider(ctx context.Context, job *j.Object, operation string, effect *j.Object) (*j.Object, error) {
	return x.waitProviderProgress(ctx, job, operation, effect, nil)
}

func (x *executionRuntime) waitProviderProgress(ctx context.Context, job *j.Object, operation string, effect *j.Object, receive func(*j.Object) error) (*j.Object, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	user := stringValue(objectValue(job.Get("owner")).Get("userId"))
	id := x.providerID(job, operation)
	transport, stop := context.WithCancel(x.host.ObservationContext())
	defer stop()
	unwatch := context.AfterFunc(ctx, func() {
		if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			stop()
		}
	})
	defer unwatch()
	observed, attempted, cancelled := false, false, false
	after := 0
	var receiveFailure error
	warning := ""
	for {
		if transport.Err() != nil || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			return nil, conversations.ErrJobDetached
		}
		command := "status"
		if observed && ctx.Err() != nil && !cancelled {
			command = "cancel"
		}
		observation := j.New("command", command, "id", id,
			"shutdown", command == "cancel" && errors.Is(context.Cause(ctx), conversations.ErrJobShutdown))
		if receive != nil {
			observation.Set("after", after)
		}
		reply, err := x.providerRequest(transport, user, observation)
		if err == nil && command == "cancel" {
			cancelled = true
		}
		if err == nil && reply.Get("status") == "missing" {
			if observed {
				return nil, &conversations.JobOutcomeUnknown{Err: errors.New("Accepted physical invocation is unavailable; inspect its original target before repeating it")}
			}
			if ctx.Err() != nil && !attempted {
				return nil, context.Cause(ctx)
			}
			attempted = true
			observation.Merge(j.New("command", "start", "input", effect, "cancelled", ctx.Err() != nil, "shutdown", errors.Is(context.Cause(ctx), conversations.ErrJobShutdown)))
			reply, err = x.providerRequest(transport, user, observation)
		}
		if err == nil {
			if progress := objectValue(reply.Get("progress")); progress != nil && receive != nil && receiveFailure == nil {
				for _, event := range values(progress.Get("events")) {
					if receiveFailure = receive(objectValue(event)); receiveFailure != nil {
						cancel(receiveFailure)
						break
					}
					after++
				}
				if progress.Get("more") == true && receiveFailure == nil {
					continue
				}
			}
			switch reply.Get("status") {
			case "done":
				if receiveFailure != nil {
					return reply, receiveFailure
				}
				return reply, nil
			case "running":
				observed = true
			default:
				err = errors.New("Physical invocation returned an incomplete observation")
			}
		}
		var unknown *conversations.JobOutcomeUnknown
		if errors.As(err, &unknown) {
			return nil, err
		}
		delay := 25 * time.Millisecond
		if err != nil {
			if transport.Err() != nil {
				return nil, conversations.ErrJobDetached
			}
			if err.Error() != warning {
				log.Printf("Physical invocation %s retains its original identity: %v", id, err)
				warning = err.Error()
			}
			delay = 3 * time.Second
		}
		var cancellation <-chan struct{}
		if !cancelled && ctx.Err() == nil {
			cancellation = ctx.Done()
		}
		if err := executionPause(transport, delay, cancellation); err != nil {
			return nil, err
		}
	}
}

func providerOutcome(reply *j.Object) (any, error) {
	problem := objectValue(reply.Get("failure"))
	if problem == nil {
		return reply.Get("value"), nil
	}
	return nil, invocationFailure(problem)
}

func (x *executionRuntime) media(ctx context.Context, job *j.Object, operation string) (any, error) {
	reply, err := x.waitProvider(ctx, job, operation, j.New("operation", operation, "job", job))
	if err != nil {
		return nil, err
	}
	value, err := providerOutcome(reply)
	if err == nil && operation == "poll" && value == nil {
		// A deferred observation has no completion to publish. Retiring only
		// this receipt lets the next observation see actual provider progress.
		_, err = x.providerRequest(ctx, jobUser(job), j.New("command", "ack", "id", x.providerID(job, operation), "receipt", reply.Get("receipt")))
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
	}
	return value, err
}

func (x *executionRuntime) acknowledgeProviders(ctx context.Context, job *j.Object) error {
	user := stringValue(objectValue(job.Get("owner")).Get("userId"))
	reply, err := x.providerRequest(ctx, user, j.New("command", "list"))
	if err != nil {
		return err
	}
	rows, _ := reply.Get("calls").([]any)
	prefix := x.providerID(job, "")
	for _, value := range rows {
		call := objectValue(value)
		if !strings.HasPrefix(stringValue(call.Get("id")), prefix) || call.Get("status") != "done" {
			continue
		}
		input := objectValue(call.Get("input"))
		failure := objectValue(call.Get("failure"))
		if !executionTerminal(job) && (failure == nil || failure.Get("outcomeUnknown") == true) && (input.Get("operation") == "cancel" || objectValue(input.Get("job")).Get("name") == "mcp__sentinel__task_run_stop") {
			// A confirmed stop still belongs to the pending action. Keep its
			// receipt while later observations wait for the external outcome.
			continue
		}
		if _, err := x.providerRequest(ctx, user, j.New("command", "ack", "id", call.Get("id"), "receipt", call.Get("receipt"))); err != nil {
			return err
		}
	}
	return nil
}

// A reply can be lost after the canonical write or receipt acknowledgement.
// Reconcile only confirmed completions; unavailable records retain every handle.
func (x *executionRuntime) reconcileProviders(ctx context.Context, users []any) error {
	// Register every profile before an unavailable record can close discovery.
	// The native supervisor can then keep healthy independent work runnable.
	for _, user := range users {
		if _, err := x.profile(stringValue(user)); err != nil {
			return err
		}
	}
	for _, userID := range users {
		user := stringValue(userID)
		reply, err := x.providerRequest(ctx, user, j.New("command", "list"))
		if err != nil {
			return err
		}
		calls, _ := reply.Get("calls").([]any)
		for _, value := range calls {
			call := objectValue(value)
			input := objectValue(call.Get("input"))
			job := objectValue(input.Get("job"))
			if job.Get("direct") == true {
				// Its caller owns publication acknowledgement. Absence from the
				// canonical job ledger is expected for an immediate invocation.
				continue
			}
			if job == nil || call.Get("status") != "done" || !strings.HasPrefix(stringValue(call.Get("id")), x.providerID(job, "")) {
				continue
			}
			if next, err := x.toolContinuation(ctx, job); err != nil {
				return err
			} else if next.Get("publicationJobId") != nil {
				continue
			}
			current, err := x.jobCall(user, "getMetadata", job.Get("id"))
			if err != nil {
				return err
			}
			row := objectValue(current)
			if row != nil && !executionTerminal(row) {
				continue
			}
			if row != nil {
				full, err := x.jobCall(user, "get", job.Get("id"))
				if err != nil {
					return err
				}
				if err := x.publishPendingResults(ctx, objectValue(full)); err != nil {
					return err
				}
			}
			if err := x.acknowledgeProviders(ctx, job); err != nil {
				return err
			}
		}
	}
	return nil
}

func cancelProviderOperation(job *j.Object) string {
	targets := []any{}
	externals, _ := job.Get("external").([]any)
	for _, item := range externals {
		external := objectValue(item)
		targets = append(targets, j.New("kind", external.Get("kind"), "id", external.Get("id")))
	}
	return fmt.Sprintf("cancel:%x", sha256.Sum256(j.Encode(targets)))
}
