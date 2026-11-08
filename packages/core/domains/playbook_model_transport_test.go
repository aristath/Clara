package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPhysicalModelFailureRetainsItsOriginalProviderMetadata(t *testing.T) {
	problem := j.New("message", "Original provider failure", "provider", j.New("message", "Original provider failure", "status", 429,
		"headers", j.New("retry-after", "17", "x-request-id", "original-request"), "body", `{"error":{"code":"capacity","param":"model"}}`,
		"error", j.New("code", "capacity", "param", "model")))
	var provider *response.ProviderError
	if err := invocationFailure(problem); !errors.As(err, &provider) || provider.Status != 429 || provider.Headers.Get("Retry-After") != "17" || provider.Headers.Get("X-Request-Id") != "original-request" || objectValue(provider.Detail).Get("param") != "model" || provider.Body == "" {
		t.Fatal("physical request lost the provider's response", err, provider)
	}
}

func TestPhysicalModelObserverFailureDrainsAndRetainsTheRequestReceipt(t *testing.T) {
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"accepted prefix\"}}]}\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "queue-provider"))
	if err != nil {
		t.Fatal(err)
	}
	settings := objectValue(h.setting("user-1", "load", nil).Get("result"))
	job := j.New("id", "observer-failure", "direct", true, "owner", j.New("userId", "user-1"))
	input := j.New("operation", "tool-effect", "job", job, "effect", j.New("kind", "playbook-model-request", "request",
		j.New("client", j.New("baseURL", settings.Get("llmBaseUrl")), "protected", true,
			"params", j.New("model", "queue-model", "stream", true, "messages", []any{}))))
	stopped := errors.New("canonical stream publication stopped")
	reply, err := x.waitProviderProgress(t.Context(), job, "original:request:0", input, func(*j.Object) error { return stopped })
	if !errors.Is(err, stopped) || reply.Get("status") != "done" || reply.Get("receipt") == nil {
		t.Fatal("observer failure lost the drained physical receipt", err, string(j.Encode(reply)))
	}
	ack, err := x.providerRequest(t.Context(), "user-1", j.New("command", "ack", "id", x.providerID(job, "original:request:0"), "receipt", reply.Get("receipt")))
	if err != nil || ack.Get("status") != "missing" {
		t.Fatal("drained physical receipt could not retire", err, string(j.Encode(ack)))
	}
}

// Unit capabilities run the actual HTTP response owner on the surviving side
// of the same retained-call contract. Application tests exercise its real Go
// subprocess and SIGKILL the separate Core owner while inference is held.
func nativeTestModelRequests(t *testing.T) func(*j.Object) (*j.Object, bool) {
	t.Helper()
	type request struct {
		reply  *j.Object
		events []any
		cancel context.CancelFunc
	}
	var mu sync.Mutex
	var pending sync.WaitGroup
	calls := map[string]*request{}
	t.Cleanup(func() {
		mu.Lock()
		for _, call := range calls {
			call.cancel()
		}
		mu.Unlock()
		pending.Wait()
	})
	return func(q *j.Object) (*j.Object, bool) {
		id := stringValue(q.Get("id"))
		if !strings.Contains(id, ":request:") {
			return nil, false
		}
		mu.Lock()
		defer mu.Unlock()
		call := calls[id]
		if q.Get("command") == "start" && call == nil {
			input := objectValue(objectValue(q.Get("input")).Get("effect"))
			if input.Get("kind") != "playbook-model-request" {
				t.Fatal("model left the physical request boundary", string(j.Encode(q)))
			}
			ctx, cancel := context.WithCancel(context.Background())
			call = &request{reply: j.New("status", "running"), cancel: cancel}
			calls[id] = call
			pending.Add(1)
			go func(call *request) {
				defer pending.Done()
				defer cancel()
				emit := func(event *j.Object) error {
					mu.Lock()
					defer mu.Unlock()
					call.events = append(call.events, j.Clone(event))
					return nil
				}
				err := response.Execute(ctx, objectValue(input.Get("request")), emit, func(event *j.Object) (*j.Object, error) {
					return j.New(), emit(event)
				})
				mu.Lock()
				defer mu.Unlock()
				call.reply = j.New("status", "done", "receipt", id, "value", nil)
				if err != nil {
					call.reply.Set("failure", j.New("message", err.Error()))
				}
			}(call)
		}
		if call == nil {
			return j.New("host", q.Get("host"), "status", "missing"), true
		}
		if q.Get("command") == "cancel" {
			call.cancel()
		}
		if q.Get("command") == "ack" && q.Get("receipt") == call.reply.Get("receipt") {
			delete(calls, id)
			return j.New("host", q.Get("host"), "status", "missing"), true
		}
		after := min(len(call.events), int(contextNumber(q.Get("after"))))
		end := min(len(call.events), after+128)
		return objectValue(j.Clone(call.reply)).Merge(j.New("host", q.Get("host"), "progress", j.New("events", j.Clone(call.events[after:end]), "after", end, "more", end < len(call.events)))), true
	}
}
