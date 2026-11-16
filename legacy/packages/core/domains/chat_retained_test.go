package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRetainedChatKeepsCurrentToolExchangeAtZeroHistory(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
		t.Error("Preparing recovered context must not generate a model response")
	})
	seedThinkingChat(t, h, "user-1", "chat", j.New(), 1000)
	thinkingDevice(t, h, j.New("recentHistoryPercent", float64(0)))
	ctx := t.Context()
	input := j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Original conversation")})
	c, err := h.prepareChatContext(ctx, "user-1", input, "retained-tools")
	if err != nil {
		t.Fatal(err)
	}
	defer c.exposure.close()
	f := &chatForeground{c: c, id: "retained-tools", retained: j.New("domain", "chat-runtime", "callId", "chat-runtime:user-1:retained-tools", "user", "user-1", "runId", "retained-tools", "sessionId", "chat")}
	f.messages = newChatMessages(c)
	f.messages.append([]any{
		j.New("role", "assistant", "content", nil, "tool_calls", []any{j.New("id", "accepted-tool", "type", "function", "function", j.New("name", "tools_list", "arguments", "{}"))}),
		j.New("role", "tool", "tool_call_id", "accepted-tool", "content", "Useful accepted tool result"),
	}, j.New("messageId", float64(77)), false)
	if err := f.captureChat(ctx, j.New("phase", "step")); err != nil {
		t.Fatal(err)
	}
	retained, err := h.retainedChat(ctx, "user-1", "retained-tools")
	if err != nil || retained == nil {
		t.Fatal("Original checkpoint unavailable", retained, err)
	}
	restored := &chatForeground{c: &chatExecutionContext{h: h, ctx: ctx, user: "user-1", session: "chat", directory: c.directory, body: input}, id: f.id, retained: retained}
	restored.restoreChat()
	prepared, err := restored.messages.prepare(200000, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	call, result := false, false
	for _, raw := range values(prepared.Get("messages")) {
		message := objectValue(raw)
		for _, raw := range values(message.Get("tool_calls")) {
			call = call || objectValue(raw).Get("id") == "accepted-tool"
		}
		result = result || message.Get("role") == "tool" && message.Get("tool_call_id") == "accepted-tool" && message.Get("content") == "Useful accepted tool result"
	}
	if !call || !result {
		t.Fatal("Recovered context dropped part of the active tool exchange", prepared.Get("messages"))
	}
}

func TestThinkingChatRetainsAcceptedStreamAndPublicationAcrossCoreReplacement(t *testing.T) {
	for _, phase := range []string{"stream", "returned"} {
		t.Run(phase, func(t *testing.T) {
			var requests atomic.Int32
			accepted, release := make(chan struct{}), make(chan struct{})
			var physical context.Context
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			defer unblock()
			h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
				if requests.Add(1) != 1 {
					t.Error("An accepted model request was repeated")
				}
				physical = r.Context()
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Original prefix \"}}]}\n\n")
				w.(http.Flusher).Flush()
				close(accepted)
				if phase == "stream" {
					select {
					case <-release:
					case <-r.Context().Done():
						t.Error("Core replacement cancelled the physical request")
						return
					}
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"retained tail α🐾\"}}]}\n\ndata: [DONE]\n\n")
			})
			seedThinkingChat(t, h, "user-1", "chat", j.New(), 1000)
			var blocked atomic.Bool
			blocked.Store(phase == "returned")
			returned := make(chan struct{}, 1)
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
				frame := objectValue(objectValue(input).Get("pending"))
				if action == "domainObservations" && frame.Get("domain") == "chat-runtime" && blocked.Load() {
					for _, value := range values(frame.Get("requests")) {
						if objectValue(value).Has("receipt") {
							select {
							case returned <- struct{}{}:
							default:
							}
							return nil, errors.New("Canonical continuation publication is temporarily unavailable")
						}
					}
				}
				return original(ctx, action, user, input)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			body := j.New("sessionId", "chat", "followUp", true, "messages", []any{j.New("role", "user", "content", "Original conversation")})
			first, err := h.startThinkingChat(ctx, "user-1", "accepted-background", body)
			if err != nil {
				t.Fatal(err)
			}
			select {
			case <-accepted:
			case <-ctx.Done():
				t.Fatal("Original request was not admitted")
			}
			if phase == "returned" {
				select {
				case <-returned:
				case <-ctx.Done():
					t.Fatal("Returned result did not reach publication")
				}
			} else {
				for {
					state, err := h.liveRuns.Snapshot("user-1", "accepted-background")
					if err == nil && state.Get("assistantContent") == "Original prefix " {
						break
					}
					if executionPause(ctx, time.Millisecond, nil) != nil {
						t.Fatal("Prefix was not published before Core replacement", state, err)
					}
				}
			}
			h.Close()
			if phase == "stream" && physical.Err() != nil {
				t.Fatal("Core owned the physical model lifetime", context.Cause(physical))
			}
			blocked.Store(false)
			unblock()
			replacement := New(h.root, h.appRoot, "user-1", original)
			replacement.ConfigureExecution(h.executionProfiles)
			defer replacement.Close()
			resumed, err := replacement.startThinkingChat(ctx, "user-1", "accepted-background", body)
			if err != nil || resumed.Get("id") != first.Get("id") || resumed.Get("assistantMessageId") != first.Get("assistantMessageId") {
				t.Fatal("Replacement did not adopt the original run", resumed, first, err)
			}
			if err := replacement.waitChatRun(ctx, "user-1", "accepted-background"); err != nil {
				t.Fatal("Retained request did not settle", err)
			}
			state, err := replacement.liveRuns.Snapshot("user-1", "accepted-background")
			if err != nil || state.Get("status") != "done" || state.Get("assistantContent") != "Original prefix retained tail α🐾" || requests.Load() != 1 {
				t.Fatal("Recovery lost or duplicated accepted output", state, err, requests.Load())
			}
			chat, err := replacement.contextDocument(replacement.thinkingFields("user-1").Merge(j.New("sessionId", "chat")))
			if err != nil || len(values(chat.Get("messages"))) != 2 || strings.Count(string(j.Encode(chat.Get("messages"))), "Original prefix retained tail") != 1 {
				t.Fatal("Recovery duplicated canonical publication", chat, err)
			}
			if frame, err := replacement.retainedChat(ctx, "user-1", "accepted-background"); err != nil || frame != nil {
				t.Fatal("Completed model still has an unacknowledged invocation", frame, err)
			}
			if replay, err := replacement.startThinkingChat(ctx, "user-1", "accepted-background", body); err != nil || replay.Get("status") != "done" || requests.Load() != 1 {
				t.Fatal("Terminal replay repeated the original work", replay, err, requests.Load())
			}
			if frame, err := replacement.retainedChat(ctx, "user-1", "accepted-background"); err != nil || frame != nil {
				t.Fatal("Terminal replay recreated a settled invocation", frame, err)
			}
		})
	}
}

func TestThinkingToolReceiptSurvivesCoreLossWithoutRepeatingAcceptedWrite(t *testing.T) {
	var requests atomic.Int32
	var target string
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		index := requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if index == 1 {
			call := j.New("index", float64(0), "id", "write-original", "type", "function", "function", j.New("name", "write_file", "arguments", string(j.Encode(j.New("path", target, "content", "Original accepted content")))))
			fmt.Fprintf(w, "data: %s\n\n", j.Encode(j.New("choices", []any{j.New("index", float64(0), "delta", j.New("tool_calls", []any{call}))})))
		} else {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Completed after original tool\"}}]}\n\n")
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	})
	seedThinkingChat(t, h, "user-1", "chat", j.New("advanced_tools_enabled", true), 1000)
	target = filepath.Join(h.root, "users", "user-1", "accepted.txt")
	var unavailable atomic.Bool
	unavailable.Store(true)
	ready := make(chan struct{}, 1)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		frame := objectValue(objectValue(args).Get("pending"))
		loop := objectValue(frame.Get("loop"))
		if action == "domainObservations" && frame.Get("domain") == "chat-runtime" && loop.Get("phase") == "step" && contextNumber(loop.Get("iterations")) == 1 && unavailable.Load() {
			select {
			case ready <- struct{}{}:
			default:
			}
			return nil, errors.New("Tool continuation publication is temporarily unavailable")
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	body := j.New("sessionId", "chat", "followUp", true, "messages", []any{j.New("role", "user", "content", "Original conversation")})
	if _, err := h.startThinkingChat(ctx, "user-1", "with-tool", body); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ready:
	case <-ctx.Done():
		t.Fatal("Original tool did not reach continuation publication")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "Original accepted content" {
		state, _ := h.liveRuns.Snapshot("user-1", "with-tool")
		t.Fatal("Original write was not accepted", string(data), err, string(j.Encode(state.Get("toolParts"))))
	}
	h.Close()
	if err := os.WriteFile(target, []byte("Later operator content"), 0600); err != nil {
		t.Fatal(err)
	}
	unavailable.Store(false)
	replacement := New(h.root, h.appRoot, "user-1", original)
	replacement.ConfigureExecution(h.executionProfiles)
	defer replacement.Close()
	if _, err := replacement.startThinkingChat(ctx, "user-1", "with-tool", body); err != nil {
		t.Fatal(err)
	}
	if err := replacement.waitChatRun(ctx, "user-1", "with-tool"); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(target)
	state, stateErr := replacement.liveRuns.Snapshot("user-1", "with-tool")
	if err != nil || stateErr != nil || string(data) != "Later operator content" || requests.Load() != 2 || state.Get("status") != "done" {
		t.Fatal("Recovery replayed a write, repeated inference or lost continuation", string(data), err, requests.Load(), state, stateErr)
	}
}

func TestThinkingChatRetriesLostModelAcknowledgementWithoutFailingOrRepeatingTheTurn(t *testing.T) {
	var requests, acknowledgements atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		index := requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if index == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"inspect-once\",\"type\":\"function\",\"function\":{\"name\":\"tools_list\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n")
		} else {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Continued after acknowledgement repair\"}}]}\n\ndata: [DONE]\n\n")
		}
	})
	seedThinkingChat(t, h, "user-1", "chat", j.New(), 1000)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		q := objectValue(input)
		if action == "jobProvider" && q.Get("command") == "ack" && strings.HasSuffix(stringValue(q.Get("id")), ":chat:request:1") && acknowledgements.Add(1) == 1 {
			// The original provider accepted cleanup, but its reply was lost.
			if _, err := original(ctx, action, user, input); err != nil {
				return nil, err
			}
			return nil, errors.New("Accepted model acknowledgement reply was lost")
		}
		return original(ctx, action, user, input)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := h.startThinkingChat(ctx, "user-1", "ack-repair", j.New("sessionId", "chat", "messages", []any{})); err != nil {
		t.Fatal(err)
	}
	if err := h.waitChatRun(ctx, "user-1", "ack-repair"); err != nil {
		t.Fatal(err)
	}
	state, err := h.liveRuns.Snapshot("user-1", "ack-repair")
	if err != nil || state.Get("status") != "done" || requests.Load() != 2 || acknowledgements.Load() < 2 || !strings.Contains(stringValue(state.Get("assistantContent")), "Continued after acknowledgement repair") {
		t.Fatal("Lost cleanup reply failed accepted work or repeated inference", state, err, requests.Load(), acknowledgements.Load())
	}
}
