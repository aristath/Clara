package host

import (
	"context"

	"fmt"
	"net/http"
	"net/http/httptest"

	"testing"
	"time"
)

func TestSpeechIsIncrementalAndCanceledRequestStops(t *testing.T) {
	first := make(chan struct{})
	stopped := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		fmt.Fprintln(w, `{"type":"audio","pcm":"AIAAQA=="}`)
		w.(http.Flusher).Flush()
		close(first)
		<-q.Context().Done()
		close(stopped)
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := New(context.Background(), Config{SpeechURL: server.URL, SpeechTimeoutMS: 10000})
	received := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := r.Speech(ctx, map[string]any{"input": "fixture"}, func(pcm []byte) error {
			if len(pcm) != 4 {
				return fmt.Errorf("truncated PCM")
			}
			close(received)
			return nil
		})
		done <- err
	}()
	select {
	case <-received:
	case <-time.After(3 * time.Second):
		t.Fatal("speech buffered until completion")
	}
	<-first
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled speech was acknowledged as completed")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("speech did not cancel")
	}
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("speech producer stayed connected after cancellation")
	}
}
