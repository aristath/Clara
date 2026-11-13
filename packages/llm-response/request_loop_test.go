package response

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDefaultLoopRetryCeilingPreservesOriginalMessages(t *testing.T) {
	var calls atomic.Int32
	input := inputRequest("", true)
	messages := j.Clone(obj(input.Get("params")).Get("messages"))
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		wire, err := j.Decode(body)
		if err != nil {
			t.Error(err)
			return
		}
		if !j.DeepEqual(obj(wire).Get("messages"), messages) {
			t.Error("Loop retry changed original messages", js(obj(wire).Get("messages")))
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"!!!\"}}]}\n\ndata: [DONE]\n\n")
	})))
	defer provider.Close()
	obj(input.Get("client")).Set("baseURL", provider.URL)
	obj(input.Get("options")).Merge(New("loopGuard", New("repeats", 3, "checkIntervalMs", 0), "onLoopDetected", true))
	loops := 0
	err := Execute(t.Context(), input, func(*Object) error { return nil }, func(event *Object) (*Object, error) {
		if num(event.Get("attempt")) != float64(loops) || event.Get("willRetry") != (loops < 30) {
			t.Error("Default repetition retry boundary changed", js(event))
		}
		loops++
		return New(), nil
	})
	var loop *LoopError
	if !errors.As(err, &loop) || calls.Load() != 31 || loops != 31 {
		t.Fatal("Default repetition safeguard lost its bound", err, calls.Load(), loops)
	}
}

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

func TestContextAuthorityIsExplicitAndPreservesReasoningControls(t *testing.T) {
	for _, tool := range []bool{false, true} {
		for _, authority := range []bool{false, true} {
			request, err := BuildModelRequest(New("model", "fixture", "messages", []any{New("role", "system", "content", "From CONTEXT")}, "reasoningEffort", "off", "contextAuthoritative", authority), tool, "")
			if err != nil {
				t.Fatal(err)
			}
			kwargs := obj(request.Get("chat_template_kwargs"))
			if truth(kwargs.Get("clara_context_authoritative")) != authority {
				t.Fatal("CONTEXT authority leaked into a different caller", request)
			}
			if !tool && kwargs.Get("enable_thinking") != false {
				t.Fatal("authority replaced configured reasoning", request)
			}
		}
	}
}

func TestNativeLoopProtectionKeepsLongPeriodScanAndLogOnlyOutput(t *testing.T) {
	for _, logOnly := range []bool{false, true} {
		t.Run(fmt.Sprint(logOnly), func(t *testing.T) {
			var calls, warnings, chunks atomic.Int32
			unit := "ab"
			if !logOnly {
				var value strings.Builder
				for i := 0; i < 4000; i++ {
					value.WriteRune(rune(0x1000 + i))
				}
				unit = value.String()
			}
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\n", j.Encode(New("choices", []any{New("index", 0, "delta", New("content", strings.Repeat(unit, 3)))})))
				w.(http.Flusher).Flush()
				if !logOnly {
					<-r.Context().Done()
					return
				}
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(New("choices", []any{New("index", 0, "delta", New("content", " done"))})))
			})))
			defer provider.Close()
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			input := inputRequest(provider.URL, true)
			options := obj(input.Get("options"))
			options.Merge(New("maxRetries", 0, "loopGuard", New("windowBytes", 128000, "repeats", 3, "checkIntervalMs", 5)))
			if logOnly {
				options.Set("action", "log")
			}
			err := Execute(ctx, input, func(event *Object) error {
				if event.Get("type") == "warning" {
					warnings.Add(1)
				}
				if event.Get("type") == "chunk" {
					chunks.Add(1)
				}
				return nil
			}, nil)
			var loop *LoopError
			if logOnly {
				if err != nil || chunks.Load() != 2 || warnings.Load() != 1 {
					t.Fatal("Log-only detection changed output or failed to warn once", err, chunks.Load(), warnings.Load())
				}
			} else if !errors.As(err, &loop) || chunks.Load() != 1 {
				t.Fatal("Periodic long scan lost loop protection", err, chunks.Load())
			}
			if calls.Load() != 1 {
				t.Fatal("Loop protection replayed a terminal request", calls.Load())
			}
		})
	}
}
