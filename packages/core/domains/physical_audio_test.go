package domains

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAcceptedSpeechPreparationOutlivesObserverAndReturnsItsOriginalReceipt(t *testing.T) {
	var generations atomic.Int64
	accepted, release := make(chan struct{}), make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/speech/prepare" {
			t.Error("unexpected native speech request", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		generations.Add(1)
		close(accepted)
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("observer loss cancelled accepted native preparation")
			return
		}
		jsonResponse(w, 200, j.New("input", j.New("input", "original words", "mode", "custom", "language", "English", "seed", float64(7))))
	}))
	defer backend.Close()
	p := NewExecutionProvider(t.TempDir(), func(context.Context, string, string, any) (any, error) {
		t.Error("native speech preparation called Node")
		return nil, errors.New("Node is unavailable")
	})
	t.Cleanup(func() { _ = p.Close(context.Background()) })
	input := j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", "user-1")), "effect", j.New("kind", "speech-prepare",
		"config", j.New("speechURL", backend.URL, "speechTimeoutMs", float64(5000)),
		"input", j.New("input", "original words", "mode", "custom", "language", "English")))
	ctx, cancel := context.WithCancel(context.Background())
	value, err := p.Call(ctx, "jobProvider", "user-1", j.New("command", "start", "id", "speech-once", "input", input))
	if err != nil || objectValue(value).Get("status") != "running" {
		t.Fatal(value, err)
	}
	<-accepted
	cancel()
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	var receipt *j.Object
	for {
		value, err = p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "status", "id", "speech-once"))
		receipt = objectValue(value)
		if err != nil || receipt.Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("accepted speech did not finish", value)
		}
		time.Sleep(time.Millisecond)
	}
	if err != nil || receipt.Has("failure") || objectValue(receipt.Get("value")).Get("seed") != float64(7) {
		t.Fatal(string(j.Encode(receipt)), err)
	}
	repeated, err := p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "speech-once", "input", input))
	if err != nil || objectValue(repeated).Get("receipt") != receipt.Get("receipt") || generations.Load() != 1 {
		t.Fatal("accepted preparation was repeated", repeated, generations.Load(), err)
	}
	_, err = p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "speech-once", "receipt", receipt.Get("receipt")))
	if err != nil {
		t.Fatal(err)
	}
}

func TestAudioApplicationReturnsRetainedOutcomeWhenOriginalExecutorHasBeenReplaced(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "jobProvider" || objectValue(args).Get("command") != "ack" {
			t.Fatal("saved audio outcome dispatched another effect", action, args)
		}
		return j.New("status", "replaced", "host", "replacement"), nil
	})
	defer h.Close()
	accepted := j.New("input", j.New("input", "original accepted words"))
	reply := h.audioApplication(t.Context(), j.New("user", "user-1", "callId", "original", "host", "original-host", "effect", j.New("kind", "speech-prepare"), "outcome", j.New("status", "done", "receipt", "original-receipt", "value", accepted)))
	if !j.DeepEqual(reply.Get("result"), accepted) || reply.Has("next") {
		t.Fatal("retained audio became unavailable after executor replacement", reply)
	}
}

func TestCancelledAudioApplicationDoesNotAdmitOrRetainPhysicalWork(t *testing.T) {
	f := nativeAudioFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("cancelled request reached the speech provider")
	}))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := f.h.runAudioApplication(ctx, "user-1", j.New("kind", "speech-prepare", "input", j.New("input", "Do not generate")))
	if !errors.Is(err, context.Canceled) || f.p.audio.Initialized() || len(f.p.calls.inventory("user-1")) != 0 {
		t.Fatal("cancelled audio application admitted physical work", err)
	}
	observed := f.p.observations.observe(nil)
	if len(values(observed.Get("active"))) != 0 {
		t.Fatal("cancelled audio application retained a new action", observed)
	}
}

func TestBrowserSpeechStreamsPCMAndReceiptWithoutNodeAndCancelsItsOwnGeneration(t *testing.T) {
	var submitted atomic.Int64
	cancelled := make(chan struct{}, 1)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		submitted.Add(1)
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = w.Write([]byte("{\"type\":\"audio\",\"pcm\":\"AAAAAA==\"}\n"))
		_ = http.NewResponseController(w).Flush()
		if submitted.Load() == 1 {
			_, _ = w.Write([]byte("{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n"))
		} else {
			<-r.Context().Done()
			cancelled <- struct{}{}
		}
	}))
	defer backend.Close()
	p := NewExecutionProvider(t.TempDir(), nil)
	t.Cleanup(func() { _ = p.Close(context.Background()) })
	input := j.New("config", j.New("speechURL", backend.URL, "speechTimeoutMs", float64(5000)), "format", "ndjson", "input", j.New("input", "current words", "mode", "custom", "language", "English"))
	w := httptest.NewRecorder()
	p.StreamAudio(w, httptest.NewRequest("POST", "/native-audio", nil), "user-1", input)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"pcm":"AAAAAA=="`) || !strings.Contains(w.Body.String(), `"type":"done"`) || submitted.Load() != 1 {
		t.Fatal(w.Code, w.Body.String(), submitted.Load())
	}
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		p.StreamAudio(httptest.NewRecorder(), httptest.NewRequest("POST", "/native-audio", nil).WithContext(ctx), "user-1", input)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for submitted.Load() != 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("browser disconnect did not cancel its generation")
	}
	<-finished
	if submitted.Load() != 2 || p.audio.ActiveStreams() != 0 {
		t.Fatal("cancelled stream replayed or retained a physical consumer")
	}
}
