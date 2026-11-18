package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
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

// Unit capabilities use the production retained native model implementation.
// Application tests also replace the separate Core observer during inference.
func nativeTestModelRequests(t *testing.T) func(string, *j.Object) (*j.Object, bool, error) {
	t.Helper()
	lifetime, cancel := context.WithCancel(t.Context())
	calls := newPhysicalCalls(lifetime, func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		effect := objectValue(input.Get("effect"))
		templates := stringValue(objectValue(effect.Get("request")).Get("templateDirectory"))
		return physicalModel(ctx, templates, effect, call)
	})
	t.Cleanup(func() { cancel(); calls.running.Wait() })
	return func(user string, request *j.Object) (*j.Object, bool, error) {
		if !strings.Contains(stringValue(request.Get("id")), ":request:") {
			return nil, false, nil
		}
		reply, err := calls.request(user, request)
		if err == nil {
			reply.Set("host", request.Get("host"))
		}
		return reply, true, err
	}
}
