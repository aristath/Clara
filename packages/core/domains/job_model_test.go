package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeToolModelRetainsAcceptedCompletionThroughPublicationRepair(t *testing.T) {
	var requests atomic.Int32
	var h *Handler
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		work := h.nativeAgentWork()
		if len(work) != 1 || objectValue(work[0]).Get("kind") != "review" || objectValue(work[0]).Get("id") != "isolated-agent" {
			t.Error("native isolated inference did not retain its busy lifetime", work)
		}
		input, err := readBody(r)
		request := objectValue(input)
		if err != nil || request.Get("model") != "selected-model" || request.Get("stream") != false || request.Get("max_tokens") != float64(32768) || request.Get("reasoning_effort") != "configured" {
			t.Error("selected raw model request was changed", input, err)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"id":"original-completion","choices":[{"finish_reason":"stop","message":{"content":"Accepted α🐾 response"}}]}`)
	})))
	defer server.Close()
	var mu sync.Mutex
	var retained *j.Object
	var publicationUnavailable atomic.Bool
	publicationUnavailable.Store(true)
	ready := make(chan struct{}, 1)
	h = New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, value any) (any, error) {
		if action == "contextProvider" && objectValue(value).Get("provider") == "agent-work-change" {
			return nil, nil // Data-only busy wakeup; inference stays native.
		}
		if action != "domainObservations" {
			t.Errorf("native model delegated transport to %s", action)
		}
		pending := objectValue(objectValue(value).Get("pending"))
		if pending != nil {
			if objectValue(pending.Get("nativeModel")).Get("reply") != nil && publicationUnavailable.Load() {
				select {
				case ready <- struct{}{}:
				default:
				}
				return nil, errors.New("local observation temporarily unavailable")
			}
			mu.Lock()
			retained = j.Clone(pending).(*j.Object)
			mu.Unlock()
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "physical-fixture"))
	if err != nil {
		t.Fatal(err)
	}
	effect := j.New("kind", "model-completion", "client", j.New("baseURL", server.URL+"/v1", "apiKey", "fixture", "priority", "normal"), "params", j.New("model", "selected-model", "stream", false, "max_tokens", 32768, "reasoning_effort", "configured", "messages", []any{j.New("role", "user", "content", "Literal prompt")}), "options", j.New("maxRetries", 0))
	frame := j.New("callId", "original", "toolInvocation", j.New("name", "spawn_agent", "user", "user-1"), "effect", effect)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	completed := make(chan *j.Object, 1)
	failed := make(chan error, 1)
	go func() {
		reply, err := x.nativeToolModel(ctx, frame, effect, "original-model")
		completed <- reply
		failed <- err
	}()
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		publicationUnavailable.Store(false)
		t.Fatal("model did not reach local publication repair")
	}
	if work := h.nativeAgentWork(); len(work) != 0 {
		t.Fatal("completed inference remained busy during local publication repair", work)
	}
	cancel() // Cancellation cannot discard the model's already returned result.
	publicationUnavailable.Store(false)
	var original *j.Object
	select {
	case original = <-completed:
	case <-time.After(5 * time.Second):
		t.Fatal("accepted completion did not recover")
	}
	if err := <-failed; err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	recovered := j.Clone(retained).(*j.Object)
	mu.Unlock()
	replay, err := x.nativeToolModel(context.Background(), recovered, effect, "original-model")
	if err != nil || !j.DeepEqual(original, replay) || requests.Load() != 1 || objectValue(replay.Get("failure")) != nil {
		t.Fatal("publication recovery repeated or discarded the completion", replay, err, requests.Load())
	}
	if work := h.nativeAgentWork(); len(work) != 0 {
		t.Fatal("receipt replay acquired another model lifetime", work)
	}
	choices := values(objectValue(replay.Get("value")).Get("choices"))
	if objectValue(replay.Get("value")).Get("id") != "original-completion" || len(choices) != 1 || objectValue(objectValue(choices[0]).Get("message")).Get("content") != "Accepted α🐾 response" {
		t.Fatal("raw model outcome changed", replay)
	}
	objectValue(recovered.Get("nativeModel")).Del("reply")
	_, err = x.nativeToolModel(context.Background(), recovered, effect, "original-model")
	var unknown *conversations.JobOutcomeUnknown
	if !errors.As(err, &unknown) || requests.Load() != 1 {
		t.Fatal("interrupted inference was repeated", err, requests.Load())
	}
}

func TestNativeToolModelRetainsProviderFailureWithoutAnotherRequest(t *testing.T) {
	var calls atomic.Int32
	const body = `{"error":{"message":"Original model transport failure"}}`
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(503)
		fmt.Fprint(w, body)
	})))
	defer server.Close()
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, value any) (any, error) {
		if action == "contextProvider" && objectValue(value).Get("provider") == "agent-work-change" {
			return nil, nil // Data-only busy wakeup; inference stays native.
		}
		if action != "domainObservations" {
			t.Errorf("native model delegated transport to %s", action)
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "physical-fixture"))
	if err != nil {
		t.Fatal(err)
	}
	effect := j.New("client", j.New("baseURL", server.URL+"/v1", "apiKey", "fixture", "priority", "normal"), "params", j.New("model", "selected", "stream", false, "messages", []any{j.New("role", "user", "content", "Literal prompt")}), "options", j.New("maxRetries", 0))
	frame := j.New("callId", "failure", "toolInvocation", j.New("name", "spawn_agent", "user", "user-1"), "effect", effect)
	first, err := x.nativeToolModel(context.Background(), frame, effect, "original-failure")
	if err != nil {
		t.Fatal(err)
	}
	second, err := x.nativeToolModel(context.Background(), frame, effect, "original-failure")
	problem := objectValue(second.Get("failure"))
	if err != nil || calls.Load() != 1 || !j.DeepEqual(first, second) || problem.Get("status") != float64(503) || problem.Get("body") != body || !strings.Contains(stringValue(problem.Get("message")), "Original model transport failure") {
		t.Fatal("provider failure was changed or repeated", string(j.Encode(first)), string(j.Encode(second)), err, calls.Load())
	}
	if work := h.nativeAgentWork(); len(work) != 0 {
		t.Fatal("failed inference did not release its native busy lifetime", work)
	}
}
