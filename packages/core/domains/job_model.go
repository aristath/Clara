package domains

import (
	"context"
	"errors"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The existing tool invocation receipt owns both the started model exchange and
// its returned outcome. JobHost owns the live coroutine and cancellation. There
// is no second provider registry, and recovery never repeats interrupted inference.
func (x *executionRuntime) nativeToolModel(ctx context.Context, frame, effect *j.Object, operation string) (*j.Object, error) {
	if previous := objectValue(frame.Get("nativeModel")); previous.Get("operation") == operation {
		if reply := objectValue(previous.Get("reply")); reply != nil {
			return reply, nil
		}
		return nil, &conversations.JobOutcomeUnknown{Err: errors.New("Model exchange was interrupted; its stored input and accepted tool results remain available")}
	}
	// A Node-only handoff drains accepted native inference before detaching
	// its job observer. Waiting new calls still obey cancellation and cannot
	// enter after that observer has been detached.
	for !x.nativeModels.TryRLock() {
		if err := executionPause(ctx, 25*time.Millisecond, nil); err != nil {
			return nil, context.Cause(ctx)
		}
	}
	defer x.nativeModels.RUnlock()
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	if x.host.ObservationContext().Err() != nil {
		return nil, conversations.ErrJobDetached
	}
	publication := x.registryContext(x.host.ObservationContext())
	model := j.New("operation", operation)
	frame.Set("nativeModel", model)
	retain := func() error {
		for {
			if publication.Err() != nil {
				return conversations.ErrJobDetached
			}
			reply := x.handler.retainToolReply(publication, frame, j.New("next", frame))
			if reply.Get("receiptPending") != true {
				return nil
			}
			if err := executionPause(publication, 250*time.Millisecond, nil); err != nil {
				return err
			}
		}
	}
	if err := retain(); err != nil {
		return nil, err
	}
	var completion any
	err := func() error {
		release := x.handler.beginAgentWork("review", "isolated-agent")
		defer release()
		return response.Execute(ctx, effect.Copy().Merge(j.New("templateDirectory", filepath.Join(x.handler.root, "model-templates"))), func(event *j.Object) error {
			if event.Get("type") == "result" {
				completion = event.Get("result")
			}
			return nil
		}, func(*j.Object) (*j.Object, error) { return j.New(), nil })
	}()
	reply := j.New("status", "done", "value", completion)
	if err != nil {
		problem := j.New("message", err.Error())
		var provider *response.ProviderError
		if errors.As(err, &provider) {
			problem.Merge(provider.Value())
		}
		reply.Set("failure", problem)
	}
	model.Set("reply", reply)
	if err := retain(); err != nil {
		return nil, err
	}
	return reply, nil
}
