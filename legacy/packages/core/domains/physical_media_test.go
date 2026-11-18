package domains

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeMediaDeleteRetainsStatusAndCancelsItsUnusedBodyWithoutNode(t *testing.T) {
	for _, status := range []int{200, 204, 404, 503} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var requests atomic.Int32
			closed := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				if r.Method != "DELETE" || r.URL.EscapedPath() != "/jobs/original%2Fopaque" || r.ContentLength != 0 {
					t.Error("original cleanup request changed", r.Method, r.URL.String(), r.ContentLength)
				}
				w.WriteHeader(status)
				w.(http.Flusher).Flush()
				if status != 204 {
					<-r.Context().Done()
				}
				close(closed)
			}))
			defer server.Close()
			provider := NewExecutionProvider(t.TempDir(), nil)
			defer func() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_, _ = provider.Call(ctx, "jobProvider", "user-1", j.New("command", "cancel", "id", "original-delete"))
				if err := provider.Close(ctx); err != nil {
					t.Error(err)
				}
			}()
			input := physicalTestInput("media-backend-delete")
			objectValue(input.Get("effect")).Set("url", server.URL+"/jobs/original%2Fopaque")
			start := j.New("command", "start", "id", "original-delete", "input", input)
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
				t.Fatal(err)
			}
			reply := waitNativePhysicalReceipt(t, provider, "original-delete")
			if reply.Has("failure") || !j.DeepEqual(reply.Get("value"), j.New("status", status)) {
				t.Fatal("original HTTP status changed", string(j.Encode(reply)))
			}
			select {
			case <-closed:
			case <-time.After(5 * time.Second):
				t.Fatal("cleanup waited for an unused response body")
			}
			if again, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(reply, again) || requests.Load() != 1 {
				t.Fatal("observing accepted cleanup repeated DELETE", err)
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original-delete", "receipt", reply.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestNativeMediaDeleteCancellationReachesItsOriginalRequest(t *testing.T) {
	accepted, closed := make(chan struct{}), make(chan struct{})
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		close(accepted)
		<-r.Context().Done()
		close(closed)
	}))
	defer server.Close()
	provider := NewExecutionProvider(t.TempDir(), nil)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, _ = provider.Call(ctx, "jobProvider", "user-1", j.New("command", "cancel", "id", "cancel-delete"))
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
		}
	}()
	input := physicalTestInput("media-backend-delete")
	objectValue(input.Get("effect")).Set("url", server.URL+"/jobs/original")
	start := j.New("command", "start", "id", "cancel-delete", "input", input)
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
		t.Fatal(err)
	}
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("cleanup request did not start")
	}
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "cancel", "id", "cancel-delete")); err != nil {
		t.Fatal(err)
	}
	reply := waitNativePhysicalReceipt(t, provider, "cancel-delete")
	if objectValue(reply.Get("failure")).Get("message") != "Tool invocation cancelled" {
		t.Fatal("cleanup lost its original cancellation cause", string(j.Encode(reply)))
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("cleanup cancellation did not reach the original transport")
	}
	if again, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(again, reply) || requests.Load() != 1 {
		t.Fatal("cancelled cleanup was submitted again", err)
	}
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "cancel-delete", "receipt", reply.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}
