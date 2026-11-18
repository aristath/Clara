package response

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync/atomic"
	"testing"
	"time"
)

// These assertions previously exercised the TS streamWithTools adapter. The
// native response loop now owns both round admission and provider failures.
func TestAgentRoundLimitStillAllowsTheFinalAnswer(t *testing.T) {
	for _, final := range []bool{false, true} {
		t.Run(map[bool]string{false: "limit", true: "final answer"}[final], func(t *testing.T) {
			requests, tools := 0, 0
			var result *Object
			err := ExecuteAgentWithRequest(t.Context(), New("maxRounds", 2, "messages", []any{New("role", "user", "content", "Use tools")}), func(event *Object) error {
				if event.Get("type") == "agent-result" {
					result = obj(event.Get("result"))
				}
				return nil
			}, func(event *Object) (*Object, error) {
				if event.Get("type") == "tool" {
					tools++
					return New("result", "Accepted result"), nil
				}
				return New(), nil
			}, func(_ context.Context, _ *Object, emit Emit, _ Callback) error {
				requests++
				delta := New("tool_calls", []any{New("index", 0, "id", fmt.Sprintf("call-%d", requests), "function", New("name", "controlled_tool", "arguments", "{}"))})
				if final && requests == 3 {
					delta = New("content", "Done.")
				}
				return emit(New("type", "chunk", "chunk", New("choices", []any{New("delta", delta)})))
			})
			want := "max_rounds"
			if final {
				want = "done"
			}
			if err != nil || requests != 3 || tools != 2 || result.Get("stoppedReason") != want || final && result.Get("content") != "Done." {
				t.Fatal("round boundary repeated tools or blocked a final answer", err, requests, tools, result)
			}
		})
	}
}

func TestAgentWaitsForAcceptedToolBeforeTheNextRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	var requests atomic.Int32
	var result *Object
	names := []string{}
	go func() {
		done <- ExecuteAgentWithRequest(ctx, New("messages", []any{New("role", "user", "content", "Generate an image and save your presence")}), func(event *Object) error {
			if event.Get("type") == "agent-result" {
				result = obj(event.Get("result"))
			}
			return nil
		}, func(event *Object) (*Object, error) {
			if event.Get("type") != "tool" {
				return New(), nil
			}
			names = append(names, text(obj(event.Get("call")).Get("name")))
			if len(names) == 1 {
				close(entered)
				select {
				case <-release:
					return New("result", New("text", "Saved image: exact-image-id")), nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return New("result", New("text", "Presence saved.")), nil
		}, func(_ context.Context, _ *Object, emit Emit, _ Callback) error {
			turn := requests.Add(1)
			delta := New("content", "Both actions completed.")
			if turn <= 2 {
				name := []string{"generate_image", "presence_write"}[turn-1]
				delta = New("tool_calls", []any{New("index", 0, "id", name, "function", New("name", name, "arguments", "{}"))})
			}
			return emit(New("type", "chunk", "chunk", New("choices", []any{New("delta", delta)})))
		})
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("first tool was not reached")
	}
	if requests.Load() != 1 {
		t.Error("model advanced before the accepted image result", requests.Load())
	}
	close(release)
	select {
	case err := <-done:
		if err != nil || requests.Load() != 3 || !reflect.DeepEqual(names, []string{"generate_image", "presence_write"}) || result.Get("content") != "Both actions completed." {
			t.Fatal("tool/model ordering changed", err, requests.Load(), names, result)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("model did not continue after tool publication")
	}
}

func TestAgentProviderErrorsDoNotBecomeToolCalls(t *testing.T) {
	for _, message := range []string{`Failed to parse input at pos 12: <tool_call><function=missing_tool>{"x":1}</function></tool_call>`, "Failed to parse input at pos 3: garbage"} {
		t.Run(message, func(t *testing.T) {
			failure := errors.New(message)
			requests, tools := 0, 0
			err := ExecuteAgentWithRequest(t.Context(), New("messages", []any{New("role", "user", "content", "Prompt")}), func(*Object) error { return nil }, func(event *Object) (*Object, error) {
				if event.Get("type") == "tool" {
					tools++
				}
				return New(), nil
			}, func(context.Context, *Object, Emit, Callback) error { requests++; return failure })
			if !errors.Is(err, failure) || requests != 1 || tools != 0 {
				t.Fatal("provider failure was rewritten or replayed", err, requests, tools)
			}
		})
	}
}
