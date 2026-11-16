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

func eventually(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for !condition() {
		select {
		case <-deadline:
			t.Fatal("Expected state did not arrive")
		case <-time.After(5 * time.Millisecond):
		}
	}
}
func breakReply(t *testing.T, w http.ResponseWriter) {
	t.Helper()
	connection, _, err := w.(http.Hijacker).Hijack()
	if err != nil {
		t.Error(err)
		return
	}
	_ = connection.Close()
}
func TestReplacementDrainsAReleasedGenerationAfterItsActiveCall(t *testing.T) {
	gate, started := make(chan struct{}), make(chan struct{})
	var once sync.Once
	open := func() { once.Do(func() { close(gate) }) }
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/tools" {
			fmt.Fprint(w, `{"tools":[{"name":"echo","inputSchema":{}}]}`)
			return
		}
		close(started)
		<-gate
		fmt.Fprint(w, `{"content":[{"type":"text","text":"Produced once"}]}`)
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	pool := NewPool(ctx)
	defer func() { open(); pool.Shutdown(); server.Close() }()
	config := Config{Name: "fixture", Transport: "http-adapter", URL: server.URL}
	pool.Acquire("first", []Config{config})
	pool.Initial(ctx, "first")
	original := pool.Snapshot("first").Handles[0]
	completed := make(chan Result, 1)
	failures := make(chan error, 1)
	go func() {
		result, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{}`))
		completed <- result
		failures <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("Call was not dispatched")
	}
	config.URL += "/replacement"
	pool.Acquire("second", []Config{config})
	pool.Initial(ctx, "second")
	released := make(chan struct{})
	go func() { pool.Release("first"); close(released) }()
	eventually(t, func() bool { _, exists := pool.State().Leases["first"]; return !exists })
	select {
	case <-released:
		t.Fatal("Connection retired before its accepted work completed")
	default:
	}
	open()
	if result := <-completed; result.Text != "Produced once" {
		t.Fatal(result)
	}
	if err := <-failures; err != nil {
		t.Fatal(err)
	}
	select {
	case <-released:
	case <-ctx.Done():
		t.Fatal("Retired generation did not close")
	}
	if pool.Snapshot("second").Handles[0].Generation == original.Generation {
		t.Fatal("Replacement reused the retired generation")
	}
}
func TestDelayedAdapterFailureCannotRetireAReconnectedHandle(t *testing.T) {
	gate, started := make(chan struct{}), make(chan struct{})
	var once sync.Once
	open := func() { once.Do(func() { close(gate) }) }
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/tools" {
			fmt.Fprint(w, `{"tools":[{"name":"echo","inputSchema":{}}]}`)
			return
		}
		var request struct {
			Arguments struct {
				ID int `json:"id"`
			} `json:"arguments"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			return
		}
		switch request.Arguments.ID {
		case 1:
			close(started)
			<-gate
			breakReply(t, w)
		case 2:
			breakReply(t, w)
		default:
			fmt.Fprint(w, `{"content":[{"type":"text","text":"Healthy"}]}`)
		}
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	pool := NewPool(ctx)
	defer func() { open(); pool.Shutdown(); server.Close() }()
	pool.Acquire("lease", []Config{{Name: "fixture", Transport: "http-adapter", URL: server.URL}})
	pool.Initial(ctx, "lease")
	original := pool.Snapshot("lease").Handles[0]
	delayed := make(chan error, 1)
	go func() {
		_, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{"id":1}`))
		delayed <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("Call was not dispatched")
	}
	if _, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{"id":2}`)); err == nil {
		t.Fatal("Missing reply was accepted")
	}
	reconnected := pool.Ensure(ctx, "lease", "fixture", false)
	if reconnected == nil || reconnected == original {
		t.Fatal("Connection did not recover")
	}
	open()
	if err := <-delayed; err == nil {
		t.Fatal("Delayed failure disappeared")
	}
	if got := pool.Snapshot("lease").Handles; len(got) != 1 || got[0] != reconnected {
		t.Fatal("An old call failure retired the new connection")
	}
	if result, err := pool.Call(ctx, reconnected.Generation, "echo", json.RawMessage(`{"id":3}`)); err != nil || result.Text != "Healthy" {
		t.Fatal(result, err)
	}
}
