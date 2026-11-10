package domains

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func completionInput(base string) *j.Object {
	input := physicalTestInput("subconscious-completion")
	objectValue(input.Get("effect")).Merge(j.New("client", j.New("baseURL", base+"/v1", "apiKey", "fixture", "priority", "background", "idleTimeoutMs", 0),
		"params", j.New("model", "configured-subconscious", "messages", []any{j.New("role", "user", "content", "Literal identity request α🐾")}, "stream", false, "max_tokens", 128),
		"options", j.New("maxRetries", 0)))
	return input
}

func TestNativeCompletionRetainsTheOriginalRequestAndRawOutcomeWithoutNode(t *testing.T) {
	for _, status := range []int{200, 503, 504} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			accepted, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			var requests atomic.Int32
			completion := j.New("id", "original", "model", "configured-subconscious", "choices", []any{j.New("finish_reason", "stop", "message", j.New("content", "Original literal selection α🐾"))}, "extra", []any{nil, true, "opaque"})
			rawFailure := string(j.Encode(j.New("error", j.New("message", "Original model transport failure "+strings.Repeat("🐾", 300)))))
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if requests.Add(1) != 1 {
					t.Error("completion was resubmitted")
				}
				data, err := io.ReadAll(r.Body)
				params, decodeErr := j.Decode(data)
				want := objectValue(objectValue(completionInput("").Get("effect")).Get("params"))
				if err != nil || decodeErr != nil || r.URL.Path != "/v1/chat/completions" || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer fixture" || r.Header.Get("X-Inference-Priority") != "background" || !j.DeepEqual(params, want) {
					t.Error("original completion request changed", err, decodeErr, r.URL.Path, string(data))
				}
				close(accepted)
				<-release
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				if status == 200 {
					_, _ = w.Write(j.Encode(completion))
				} else {
					_, _ = io.WriteString(w, rawFailure)
				}
			})))
			defer server.Close()
			defer unblock()
			// No legacy effect callback exists at all in this qualification.
			provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), nil)
			defer func() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				if err := provider.Close(ctx); err != nil {
					t.Error(err)
				}
			}()
			start := j.New("command", "start", "id", "original-completion", "input", completionInput(server.URL))
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
				t.Fatal(err)
			}
			select {
			case <-accepted:
			case <-time.After(5 * time.Second):
				t.Fatal("native request did not reach controlled provider")
			}
			// Activity is global, as in the original aggregate, without exposing
			// another user's request or introducing a second activity counter.
			if active, err := provider.Call(t.Context(), "subconsciousActivity", "user-2", nil); err != nil || active != true {
				t.Fatal("native activity was lost", active, err)
			}
			if repeated, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || objectValue(repeated).Get("status") != "running" {
				t.Fatal("original request did not reattach", err)
			}
			unblock()
			reply := waitNativePhysicalReceipt(t, provider, "original-completion")
			if status == 200 {
				value := objectValue(reply.Get("value"))
				if reply.Has("failure") || !j.DeepEqual(value.Get("completion"), completion) || contextNumber(value.Get("elapsed_ms")) < 0 {
					t.Fatal("original raw completion changed", string(j.Encode(reply)))
				}
			} else {
				failure := objectValue(reply.Get("failure"))
				if failure.Get("status") != float64(status) || failure.Get("body") != rawFailure || !strings.Contains(stringValue(failure.Get("message")), "Original model transport failure") {
					t.Fatal("original HTTP failure changed", string(j.Encode(reply)))
				}
			}
			if repeated, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(repeated, reply) || requests.Load() != 1 {
				t.Fatal("saved outcome changed or retried inference", err)
			}
			if active, err := provider.Call(t.Context(), "subconsciousActivity", "user-1", nil); err != nil || active != false {
				t.Fatal("finished inference kept activity held", active, err)
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original-completion", "receipt", reply.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestNativeCompletionCancellationStopsOnlyItsOriginalTransport(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(map[bool]string{false: "user", true: "shutdown"}[shutdown], func(t *testing.T) {
			accepted, cancelled := make(chan struct{}), make(chan struct{})
			var requests atomic.Int32
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(200)
				w.(http.Flusher).Flush()
				close(accepted)
				<-r.Context().Done()
				close(cancelled)
			})))
			defer server.Close()
			provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), nil)
			defer func() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				if err := provider.Close(ctx); err != nil {
					t.Error(err)
				}
			}()
			start := j.New("command", "start", "id", "cancelled-completion", "input", completionInput(server.URL))
			defer func() {
				_, _ = provider.Call(context.Background(), "jobProvider", "user-1", j.New("command", "cancel", "id", "cancelled-completion"))
			}()
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
				t.Fatal(err)
			}
			select {
			case <-accepted:
			case <-time.After(5 * time.Second):
				t.Fatal("native request did not start")
			}
			control := j.New("command", "cancel", "id", "cancelled-completion", "shutdown", shutdown)
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", control); err != nil {
				t.Fatal(err)
			}
			select {
			case <-cancelled:
			case <-time.After(5 * time.Second):
				t.Fatal("native transport did not receive cancellation")
			}
			reply := waitNativePhysicalReceipt(t, provider, "cancelled-completion")
			if objectValue(reply.Get("failure")).Get("message") != physicalCancellation(control).Error() {
				t.Fatal("original cancellation cause changed", string(j.Encode(reply)))
			}
			if again, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(again, reply) || requests.Load() != 1 {
				t.Fatal("cancellation replayed inference", err)
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "cancelled-completion", "receipt", reply.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestNativeCompletionActivityIncludesDeclaredLegacyWorkAndPreservesOutages(t *testing.T) {
	active := true
	var failure error
	provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), func(_ context.Context, action, user string, input any) (any, error) {
		if action != "subconsciousActivity" || user != "user-1" || input != nil {
			t.Fatal("unexpected legacy action", action, user)
		}
		return active, failure
	})
	defer func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	}()
	for _, expected := range []bool{true, false} {
		active = expected
		if actual, err := provider.Call(t.Context(), "subconsciousActivity", "user-1", nil); err != nil || actual != expected {
			t.Fatal("legacy activity was lost", actual, err)
		}
	}
	failure = errors.New("Legacy activity is unavailable")
	if _, err := provider.Call(t.Context(), "subconsciousActivity", "user-1", nil); !errors.Is(err, failure) {
		t.Fatal("unknown activity became authoritative false", err)
	}
}
