package domains

import (
	"context"
	"errors"
	"log"
	"syscall"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	javascript "github.com/aristath/go-playbook-runtime/javascript"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
	"golang.org/x/sys/unix"
)

func physicalFailure(err error) *j.Object {
	detail := javascript.WorkerFailure(err)
	var jobStorage *conversations.JobStorageError
	var recordStorage *records.Error
	detail.Set("storage", errors.As(err, &jobStorage) || errors.As(err, &recordStorage))
	if !detail.Has("outcomeUnknown") {
		detail.Set("outcomeUnknown", false)
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if code := unix.ErrnoName(errno); code != "" {
			detail.Set("code", code)
		}
	}
	var provider *response.ProviderError
	if errors.As(err, &provider) {
		value := provider.Value()
		detail.Set("provider", value)
		for _, key := range []string{"status", "body", "code"} {
			if value.Has(key) {
				detail.Set(key, value.Get(key))
			}
		}
	}
	return j.New("failure", detail)
}

func physicalModel(ctx context.Context, templates string, effect *j.Object, call *physicalCall) *j.Object {
	request := objectValue(j.Clone(effect.Get("request")))
	if _, ok := objectValue(request.Get("client")).Get("baseURL").(string); !ok {
		return physicalFailure(errors.New("A configured model connection is required"))
	}
	options := objectValue(request.Get("options")).Copy()
	options.Set("onLoopDetected", true)
	request.Set("options", options)
	request.Set("templateDirectory", templates)
	err := response.Execute(ctx, request, func(event *j.Object) error {
		if event.Get("type") == "warning" {
			log.Printf("%s", stringValue(objectValue(event.Get("error")).Get("message")))
			return nil
		}
		call.publish(event)
		return nil
	}, func(event *j.Object) (*j.Object, error) {
		if event.Get("type") == "loop" {
			call.publish(event)
			return j.New(), nil
		}
		if event.Get("type") == "request" || event.Get("type") == "request-check" {
			return j.New("request", event.Get("request")), nil
		}
		return nil, errors.New("Missing native agent callback")
	})
	if err != nil {
		return physicalFailure(err)
	}
	return j.New("value", nil)
}

// Reference selectors use the same nonstreaming transport as their predecessor,
// retained beside other physical requests so Core replacement cannot repeat it.
func physicalCompletion(ctx context.Context, templates string, effect *j.Object) *j.Object {
	if _, ok := objectValue(effect.Get("client")).Get("baseURL").(string); !ok {
		return physicalFailure(errors.New("A configured model connection is required"))
	}
	started := time.Now()
	var completion any
	execute, options := response.Execute, j.New("maxRetries", 0)
	if effect.Get("kind") == "automation-completion" {
		execute, options = response.ExecuteCompletion, j.New()
	}
	err := execute(ctx, j.New("client", effect.Get("client"), "params", effect.Get("params"),
		"templateDirectory", templates, "options", options), func(event *j.Object) error {
		if event.Get("type") == "result" {
			completion = event.Get("result")
		}
		return nil
	}, func(*j.Object) (*j.Object, error) { return j.New(), nil })
	if err != nil {
		return physicalFailure(err)
	}
	if !truthy(completion) {
		return physicalFailure(errors.New("Model returned no completion"))
	}
	return j.New("value", j.New("completion", completion, "elapsed_ms", float64(time.Since(started))/float64(time.Millisecond)))
}

func (p *ExecutionProvider) subconsciousActive() bool {
	p.calls.mu.Lock()
	calls := []*physicalCall{}
	for _, value := range p.calls.calls.Values() {
		call := value.(*physicalCall)
		kind := objectValue(call.input.Get("effect")).Get("kind")
		if kind == "subconscious-completion" || kind == "automation-completion" {
			calls = append(calls, call)
		}
	}
	p.calls.mu.Unlock()
	for _, call := range calls {
		call.mu.Lock()
		running := call.reply.Get("status") == "running"
		call.mu.Unlock()
		if running {
			return true
		}
	}
	return false
}
