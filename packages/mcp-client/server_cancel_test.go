package mcpclient

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestEarlyCancellationStopsOnlyItsReadinessWait(t *testing.T) {
	gate := make(chan struct{})
	started := make(chan struct{})
	var once sync.Once
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		once.Do(func() { close(started) })
		<-gate
		fmt.Fprint(w, `{"tools":[{"name":"echo","inputSchema":{}}]}`)
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	server := NewServer(ctx)
	defer func() { close(gate); server.Pool.Shutdown(); backend.Close() }()
	server.Pool.Acquire("lease", []Config{{Name: "fixture", Transport: "http-adapter", URL: backend.URL}})
	accepted := func(op string) func() []byte {
		data, _ := json.Marshal(map[string]any{"request": Request{Op: op, ID: "lease", Name: "fixture", RequestID: "same-waiter"}})
		return server.Accept(data)
	}
	accepted("cancel")() // Arrives before the readiness request on the other channel.
	wait := accepted("ensure")
	done := make(chan []byte, 1)
	go func() { done <- wait() }()
	select {
	case data := <-done:
		var reply struct {
			Reply struct {
				Value Reply `json:"value"`
			} `json:"reply"`
		}
		if err := json.Unmarshal(data, &reply); err != nil || reply.Reply.Value.Value != nil {
			t.Fatal("Cancelled wait returned a handle", string(data), err)
		}
	case <-ctx.Done():
		t.Fatal("Pre-admission cancellation was lost")
	}
	// The shared discovery stays alive for other callers, independently of the waiter.
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("Shared connection was cancelled")
	}
	if state := server.Pool.Snapshot("lease").States; len(state) != 1 || state[0].Status != "connecting" {
		t.Fatal("Readiness cancellation retired the shared connection", state)
	}
	server.mu.Lock()
	_, retained := server.requests["same-waiter"]
	server.mu.Unlock()
	if retained {
		t.Fatal("Completed waiter did not clean up its cancellation")
	}
}

func TestCancelControlDoesNotDeleteTheAdmittedRequest(t *testing.T) {
	server := NewServer(context.Background())
	defer server.Pool.Shutdown()
	data := func(op string) []byte {
		b, _ := json.Marshal(map[string]any{"request": Request{Op: op, RequestID: "selected", ID: "lease", Name: "fixture"}})
		return b
	}
	original := server.Accept(data("ensure"))
	server.Accept(data("cancel"))()
	server.mu.Lock()
	stop, exists := server.requests["selected"]
	server.mu.Unlock()
	if !exists || stop == nil {
		t.Fatal("Cancel control deleted the request it was cancelling")
	}
	original()
	server.mu.Lock()
	_, exists = server.requests["selected"]
	server.mu.Unlock()
	if exists {
		t.Fatal("Original request did not release its registration")
	}
}
