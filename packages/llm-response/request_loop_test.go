package response

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Reasoning is guarded even when the playbook formatter emits only content.
func TestReasoningRepetitionStopsAfterItsConfiguredRetry(t *testing.T) {
	var requests atomic.Int32
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(New("choices", []any{New("index", 0, "delta", New("reasoning_content", "think-think-think-"))})))
	})))
	defer provider.Close()
	input := inputRequest(provider.URL, true)
	obj(input.Get("options")).Merge(New("loopGuard", New("repeats", 3, "checkIntervalMs", 0), "maxRetries", 1, "onLoopDetected", true))
	loops := 0
	err := Execute(t.Context(), input, func(*Object) error { return nil }, func(event *Object) (*Object, error) {
		loops++
		if event.Get("willRetry") != (loops == 1) {
			t.Error("reasoning retry boundary changed", j.Encode(event))
		}
		return New(), nil
	})
	var repeated *LoopError
	if !errors.As(err, &repeated) || requests.Load() != 2 || loops != 2 {
		t.Fatal("reasoning loop was ignored or exceeded its retry limit", err, requests.Load(), loops)
	}
}
