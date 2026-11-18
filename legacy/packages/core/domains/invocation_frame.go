package domains

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"syscall"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

type invocationError struct {
	error
	cause error
}

func (e *invocationError) Unwrap() error { return e.cause }

// Native replies retain the same failure classification at every caller. In
// particular, a raw JavaScript tool must not lose an uncertain outcome or errno.
func invocationFailure(problem *j.Object) error {
	var err error = errors.New(stringValue(problem.Get("message")))
	if provider := objectValue(problem.Get("provider")); provider != nil {
		headers := http.Header{}
		for _, key := range objectValue(provider.Get("headers")).Keys() {
			headers.Set(key, stringValue(objectValue(provider.Get("headers")).Get(key)))
		}
		err = &response.ProviderError{Message: err.Error(), Status: int(contextNumber(provider.Get("status"))), Headers: headers, Detail: provider.Get("error"), Body: stringValue(provider.Get("body"))}
	}
	if errno := contextNumber(problem.Get("errno")); errno < 0 {
		var cause error = syscall.Errno(-int(errno))
		if path, ok := problem.Get("path").(string); ok {
			if op := stringValue(problem.Get("syscall")); op != "" {
				cause = &os.PathError{Op: op, Path: path, Err: cause}
				err = mediaSourceError(cause, path, op)
			}
		}
		err = &invocationError{error: err, cause: cause}
	}
	kind := problem.Get("kind")
	if problem.Get("storage") == true || problem.Get("retryable") == true || kind == "storage" || kind == "pending" || kind == "pending-before" {
		return conversations.JobStorageUnavailable(err.Error())
	}
	if problem.Get("outcomeUnknown") == true {
		return &conversations.JobOutcomeUnknown{Err: err}
	}
	return err
}

func toolInvocationResult(reply *j.Object) (any, error) {
	if reply.Get("error") != nil {
		return reply.Get("result"), invocationFailure(reply.Copy().Merge(j.New("message", reply.Get("error"))))
	}
	return reply.Get("result"), nil
}

// Tool continuations and native playbook actions share the surviving host's
// existing opaque observations. They do not open another store or journal.
func (x *executionRuntime) retainInvocationFrame(ctx context.Context, user string, frame *j.Object) error {
	warned := false
	for {
		if ctx.Err() != nil {
			return conversations.ErrJobDetached
		}
		var err error
		if frame.Get("toolInvocation") != nil {
			reply := x.handler.retainToolReply(x.registryContext(ctx), frame, j.New("next", frame))
			if reply.Get("receiptPending") != true {
				return nil
			}
		} else {
			_, err = x.handler.callback(ctx, "domainObservations", user, j.New("pending", frame))
			if err == nil {
				return nil
			}
		}
		if !warned {
			log.Printf("Native invocation retains its original progress while publication recovers: %v", err)
			warned = true
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}
