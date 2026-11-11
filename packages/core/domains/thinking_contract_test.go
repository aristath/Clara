package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func thinkingDevice(t *testing.T, h *Handler, changes *j.Object) {
	t.Helper()
	settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
	if reply := h.setting("user-1", "save-device", settings.Copy().Merge(changes)); reply.Has("error") {
		t.Fatal(reply)
	}
}

func TestThinkingThoughtRespectsDisablementAndForegroundIndependenceAndPausesRepetition(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"A repeated private reflection\"}}]}\n\ndata: [DONE]\n\n")
	})
	id := admitThinkingThought(t, h, "Explore while the foreground remains useful")
	before := thoughtStateForTest(t, h, id)
	thinkingDevice(t, h, j.New("subconsciousEnabled", false))
	if _, err := h.thoughtTick(t.Context()); err != nil || requests.Load() != 0 || !j.DeepEqual(before, thoughtStateForTest(t, h, id)) {
		t.Fatal("Disablement changed or launched private work", requests.Load(), err)
	}
	thinkingDevice(t, h, j.New("subconsciousEnabled", true))
	finish := h.beginAgentWork("chat", "concurrent-foreground")
	defer finish()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	for range 4 {
		if _, err := h.thoughtTick(ctx); err != nil {
			t.Fatal(err)
		}
	}
	state := thoughtStateForTest(t, h, id)
	private, err := h.contextDocument(h.thinkingFields("clara").Merge(j.New("sessionId", id)))
	if err != nil || state.Get("status") != "paused" || requests.Load() != 4 || objectValue(private.Get("metadata")).Get("archived_at") != nil || len(values(private.Get("messages"))) < 5 {
		t.Fatal("Repetition lost private history or ignored the pause", state, private, err, requests.Load())
	}
	if _, err := h.thoughtTick(ctx); err != nil || requests.Load() != 4 {
		t.Fatal("Paused thought launched another generation", err, requests.Load())
	}
}

func TestThinkingThoughtMissingSourceArchivesWithoutModel(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		http.Error(w, "must not launch", 500)
	})
	id := admitThinkingThought(t, h, "Only reflect while the bound source exists")
	if _, err := h.conversationMutation(t.Context(), "user-1", h.thinkingFields("user-1").Merge(j.New("sessionId", "origin")), "delete"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.thoughtTick(t.Context()); err != nil || requests.Load() != 0 || thoughtStateForTest(t, h, id).Get("status") != "source_missing" {
		t.Fatal("Deleted source launched model work", err, requests.Load(), thoughtStateForTest(t, h, id))
	}
}

func TestThinkingAutonomyAdmissionGatesDoNotCreateCycles(t *testing.T) {
	for _, gate := range []string{"busy", "disabled", "missing-topic", "missing-model", "no-events"} {
		t.Run(gate, func(t *testing.T) {
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
				t.Error("Ineligible autonomy launched inference")
				http.Error(w, "must not launch", 500)
			})
			scope := j.New("kind", "generic", "userId", "clara", "intervalMs", float64(600000), "minIdleMs", float64(0))
			switch gate {
			case "busy":
				defer h.beginAgentWork("chat", "foreground")()
			case "disabled":
				thinkingDevice(t, h, j.New("subconsciousEnabled", false))
			case "missing-topic":
				scope.Set("topic", "removed.md")
			case "missing-model":
				scope.Merge(j.New("kind", "user", "userId", "user-1"))
				thinkingDevice(t, h, j.New("defaultModel", ""))
			case "no-events":
				scope.Merge(j.New("kind", "user", "userId", "user-1"))
			}
			ran, err := h.runAutonomy(t.Context(), scope, 1700000000000)
			if err != nil || ran {
				t.Fatal("Ineligible scope admitted a cycle", ran, err)
			}
			frames, err := h.thinkingFrames(t.Context(), "autonomy")
			if err != nil || len(frames) != 0 {
				t.Fatal("Skipped work retained an admitted cycle", frames, err)
			}
		})
	}
}

func TestThinkingAutonomyDiscoveryContinuesHealthyLanes(t *testing.T) {
	for _, broken := range []string{"topics", "profiles"} {
		t.Run(broken, func(t *testing.T) {
			h, _ := nativeAutomationFixture(t)
			thinkingDevice(t, h, j.New("autonomy", j.New("generic", j.New("enabled", true, "intervalMs", float64(600000), "minIdleMs", float64(0)), "user", j.New("enabled", true, "intervalMs", float64(600000), "minIdleMs", float64(0)))))
			h.ConfigureExecution(func(context.Context) ([]any, error) {
				if broken == "profiles" {
					return nil, errors.New("Profiles unavailable")
				}
				return []any{"user-1", "clara"}, nil
			})
			if broken == "topics" {
				if err := os.WriteFile(filepath.Join(h.root, "subconscious-topics"), []byte("Preserve damaged topic source"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			entries, err := h.autonomyScopes(t.Context())
			want := 1
			if broken == "topics" {
				want = 2
			}
			if err != nil || len(entries) != want || objectValue(objectValue(entries[0]).Get("scope")).Get("kind") != "generic" {
				t.Fatal("Unavailable discovery blocked healthy lanes", entries, err)
			}
		})
	}
}

func TestThinkingUserPromptRequiresEventsAndIsolatesRecentNotifications(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	now := time.Date(2026, 11, 9, 12, 0, 0, 0, time.UTC)
	ctx := WithConversationTime(t.Context(), now)
	settings := j.New("autonomy", j.New("user", j.New("intervalMs", float64(600000)), "generic", j.New("intervalMs", float64(600000))))
	for _, user := range []string{"user-1", "user-2"} {
		for index := 1; index <= 6; index++ {
			fields := h.thinkingFields(user).Merge(j.New("message", fmt.Sprintf("%s notice %d", user, index), "key", fmt.Sprintf("%s-%d", user, index), "now", float64(now.Add(time.Duration(index-7)*time.Minute).UnixMilli())))
			prepared, err := h.thinkingQuery(ctx, user, "notification", fields.Copy().Merge(j.New("command", "prepare-post")))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := h.thinkingQuery(ctx, user, "notification", fields.Merge(objectValue(prepared)).Merge(j.New("command", "post"))); err != nil {
				t.Fatal(err)
			}
		}
	}
	scope := j.New("kind", "user", "userId", "user-2")
	if prompt, relevant, err := h.autonomyPrompt(ctx, scope, settings, float64(now.UnixMilli())); err != nil || relevant || prompt != "" {
		t.Fatal("Sent notifications became a reason for a reminder", relevant, prompt, err)
	}
	client := &agendaClient{h: h}
	if _, err := client.call(t, j.New("domain", "events", "directory", filepath.Join(h.root, "shared/events"), "op", "create", "input", j.New("title", "Appointment", "description", "A relevant upcoming event", "at", j.New("year", float64(2026), "month", float64(11), "day", float64(9), "hour", float64(17))))); err != nil {
		t.Fatal(err)
	}
	prompt, relevant, err := h.autonomyPrompt(ctx, scope, settings, float64(now.UnixMilli()))
	if err != nil || !relevant || !strings.Contains(prompt, "A relevant upcoming event") || strings.Contains(prompt, "user-1 notice") || strings.Contains(prompt, "user-2 notice 1") {
		t.Fatal("User reminder lost events or leaked notification context", prompt, relevant, err)
	}
	for index := 2; index <= 6; index++ {
		if !strings.Contains(prompt, fmt.Sprintf("user-2 notice %d", index)) {
			t.Fatal("Missing recent notification", prompt)
		}
	}
	generic, relevant, err := h.autonomyPrompt(ctx, j.New("kind", "generic", "userId", "clara"), settings, float64(now.UnixMilli()))
	if err != nil || !relevant || strings.Contains(generic, "notice") || strings.Contains(generic, "Appointment") || !strings.Contains(generic, "# My autonomy cadence") {
		t.Fatal("Generic autonomy sampled user agendas", generic, relevant, err)
	}
}

func TestThinkingThoughtUnavailableWorkDoesNotBlockHealthySource(t *testing.T) {
	for _, unavailable := range []string{"source", "continuation"} {
		t.Run(unavailable, func(t *testing.T) {
			var requests atomic.Int32
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				requests.Add(1)
				if !strings.Contains(string(j.Encode(input.Get("messages"))), "Healthy independent question") {
					t.Error("Wrong private source launched", input)
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Healthy source continued\"}}]}\n\ndata: [DONE]\n\n")
			})
			broken := admitThinkingThought(t, h, "Retain this source while its continuation needs repair")
			other := filepath.Join(h.root, "users", "user-2", "chats")
			content := "Healthy independent question"
			chat := thoughtChat("healthy", j.New(), []any{j.New("id", float64(1), "session_id", "healthy", "role", "assistant", "created_at", float64(1700000000000), "state", "final", "finalized_at", float64(1700000000000), "content", j.New("version", float64(1), "parts", []any{j.New("type", "tool_call", "id", "healthy-call", "name", "inner_thought_start", "args", j.New("content", content))}))})
			if _, err := conversations.Write(other, chat, true, "", ""); err != nil {
				t.Fatal(err)
			}
			start := invokeUntilCompleted(t, h, t.Context(), "user-2", "inner_thought_start", j.New("content", content), j.New("sessionId", "healthy", "messageId", float64(1), "invocationId", "healthy-run:healthy-call", "callId", "healthy-start", "profile", "chat"))
			healthy := stringValue(objectValue(objectValue(start.Get("result")).Get("data")).Get("session_id"))
			if healthy == "" || healthy == broken {
				t.Fatal("Healthy admission lost its independent source", start)
			}
			if unavailable == "source" {
				directory := filepath.Join(h.root, "users", "user-1", "chats")
				if err := os.Rename(directory, directory+".unavailable"); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Rename(directory+".unavailable", directory) })
			} else {
				// Retain a pre-admission continuation whose own publication is unavailable.
				frame := j.New("domain", "thinking-runtime", "kind", "thought", "callId", "thought:unavailable", "user", "clara", "sessionId", broken, "runId", "unavailable", "phase", "start")
				if err := h.retainBackground(t.Context(), frame); err != nil {
					t.Fatal(err)
				}
				original := h.effect
				h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
					pending := objectValue(objectValue(args).Get("pending"))
					if action == "domainObservations" && pending.Get("domain") == "thinking-runtime" && pending.Get("sessionId") == broken {
						return nil, errors.New("One private continuation is unavailable")
					}
					return original(ctx, action, user, args)
				}
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := h.thoughtTick(ctx); err != nil || requests.Load() != 1 {
				t.Fatal("One unavailable continuation blocked healthy work", err, requests.Load())
			}
			if thoughtStateForTest(t, h, broken).Get("status") != "active" {
				t.Fatal("Unavailable work was discarded")
			}
			private, err := h.contextDocument(h.thinkingFields("clara").Merge(j.New("sessionId", healthy)))
			if err != nil || !strings.Contains(string(j.Encode(private.Get("messages"))), "Healthy source continued") {
				t.Fatal("Healthy result was lost", private, err)
			}
			frames, err := h.thinkingFrames(ctx, "thought")
			if err != nil || unavailable == "continuation" && (len(frames) != 1 || frames[0].Get("sessionId") != broken) || unavailable == "source" && len(frames) != 0 {
				t.Fatal("Unrelated retained work was lost", frames, err)
			}
		})
	}
}

func TestThinkingSettingsPublicationWakesNativeOwnerWithoutNode(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	wake := thinkingWakeFixture(h)
	input := j.New("domain", "settings", "user", "user-1", "callId", "master-switch", "op", "set-subconscious", "value", false)
	reply := h.privateSettings("user-1", input)
	if reply.Has("error") || reply.Get("next") == nil || wake() != 0 {
		t.Fatal("Preparation changed native timer admission", reply, wake())
	}
	reply = h.privateSettings("user-1", objectValue(reply.Get("next")))
	if reply.Has("error") || wake() != 1 || objectValue(h.setting("user-1", "load-device", nil).Get("result")).Get("subconsciousEnabled") != false {
		t.Fatal("Published master switch waited for Node to wake timers", reply, wake())
	}
}

func TestThinkingAutonomyRetainsUnavailableAdmissionAndRunsAnotherDueTopic(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Healthy topic continued\"}}]}\n\ndata: [DONE]\n\n")
	})
	thinkingDevice(t, h, j.New("autonomy", j.New("generic", j.New("enabled", true, "intervalMs", float64(600000), "minIdleMs", float64(0)), "user", j.New("enabled", false))))
	fields := j.New("directory", filepath.Join(h.root, "subconscious-topics"), "name", "garden.md", "mutation", "write", "create", true)
	before, err := h.thinkingQuery(t.Context(), "clara", "topic", fields.Copy().Merge(j.New("command", "prepare")))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.thinkingQuery(t.Context(), "clara", "topic", fields.Merge(j.New("command", "write", "before", before, "content", "A healthy independent interest"))); err != nil {
		t.Fatal(err)
	}
	frame := j.New("domain", "thinking-runtime", "kind", "autonomy", "callId", "autonomy:pending", "user", "clara", "sessionId", "system_autonomy_generic", "runId", "pending", "phase", "autonomy-begin", "scope", j.New("kind", "generic", "userId", "clara"), "startedAt", float64(100000), "prompt", "Retain the original accepted admission")
	if err := h.retainBackground(t.Context(), frame); err != nil {
		t.Fatal(err)
	}
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && pending.Get("callId") == "autonomy:pending" {
			return nil, errors.New("One scope's retained admission needs repair")
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, _, err := h.autonomyTick(ctx, nil); err != nil || requests.Load() != 1 {
		t.Fatal("One pending scope blocked a healthy due topic", requests.Load(), err)
	}
	frames, err := h.thinkingFrames(ctx, "autonomy")
	if err != nil || len(frames) != 1 || frames[0].Get("runId") != "pending" {
		t.Fatal("Original unavailable admission was discarded or duplicated", frames, err)
	}
	if value, err := h.thinkingQuery(ctx, "clara", "schedule", j.New("scope", j.New("kind", "generic", "userId", "clara"), "directory", filepath.Join(h.root, "users", "clara"), "command", "read")); err != nil || value != nil {
		t.Fatal("Pending pre-publication admission was replaced by a new schedule", value, err)
	}
}

func TestThinkingAutonomyRestWaitsForWholeTurnAndReportsExplicitCancellation(t *testing.T) {
	for _, outcome := range []string{"done", "cancelled"} {
		t.Run(outcome, func(t *testing.T) {
			accepted, release := make(chan struct{}), make(chan struct{})
			var requests atomic.Int32
			var released atomic.Bool
			unblock := func() {
				if released.CompareAndSwap(false, true) {
					close(release)
				}
			}
			defer unblock()
			h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
				index := requests.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				if index == 1 {
					fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"rest-once\",\"type\":\"function\",\"function\":{\"name\":\"autonomy_rest\",\"arguments\":\"{\\\"minutes\\\":30}\"}}]}}]}\n\ndata: [DONE]\n\n")
					return
				}
				if index == 2 {
					close(accepted)
				}
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Completed autonomous continuation\"}}]}\n\ndata: [DONE]\n\n")
			})
			thinkingDevice(t, h, j.New("autonomy", j.New("generic", j.New("enabled", true, "intervalMs", float64(7200000), "minIdleMs", float64(0)))))
			scope := j.New("kind", "generic", "userId", "clara", "intervalMs", float64(7200000), "minIdleMs", float64(0))
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			done := make(chan error, 1)
			go func() {
				ran, err := h.runAutonomy(ctx, scope, float64(time.Now().UnixMilli()))
				if !ran && err == nil {
					err = errors.New("Eligible autonomy did not run")
				}
				done <- err
			}()
			select {
			case <-accepted:
			case <-ctx.Done():
				t.Fatal("Ordinary tool continuation did not start")
			}
			read := func() *j.Object {
				t.Helper()
				value, err := h.thinkingQuery(ctx, "clara", "schedule", j.New("scope", scope, "directory", filepath.Join(h.root, "users", "clara"), "command", "read"))
				if err != nil {
					t.Fatal(err)
				}
				return objectValue(value)
			}
			record := read()
			if record.Get("nextWakeAt") != nil || objectValue(record.Get("cycle")).Get("runId") == nil {
				t.Fatal("Rest began while the turn was still generating", record)
			}
			finishedAfter := float64(time.Now().UnixMilli())
			foreground := h.beginAgentWork("chat", "foreground-arrived-after-admission")
			defer foreground()
			if outcome == "cancelled" {
				reply := h.liveRuns.Call(ctx, j.New("command", "abort", "userId", "clara", "id", objectValue(record.Get("cycle")).Get("runId")))
				if reply.Has("error") {
					t.Fatal(reply)
				}
			}
			unblock()
			select {
			case err := <-done:
				if outcome == "done" && err != nil || outcome == "cancelled" && (err == nil || !strings.Contains(err.Error(), "cancelled")) {
					t.Fatal("Scheduled completion status changed", outcome, err)
				}
			case <-ctx.Done():
				t.Fatal("Scheduled turn did not settle")
			}
			record = read()
			if record.Get("cycle") != nil || contextNumber(record.Get("completedAt")) < finishedAfter || contextNumber(record.Get("nextWakeAt")) != contextNumber(record.Get("completedAt"))+7200000 || record.Get("lastRestMinutes") != float64(30) || requests.Load() != 2 {
				t.Fatal("Rest ignored whole-turn completion, configured minimum or saved choice", record, requests.Load())
			}
		})
	}
}

func TestThinkingUserAutonomyReusesItsOrdinaryProfileChat(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		requests.Add(1)
		if input.Get("model") != "queue-model" || !strings.Contains(string(j.Encode(input.Get("messages"))), "Current user: user-1") {
			t.Error("User reminder lost the foreground profile/model", input)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"A user reminder\"}}]}\n\ndata: [DONE]\n\n")
	})
	now := time.Now()
	at := now.Add(time.Hour)
	client := &agendaClient{h: h}
	if _, err := client.call(t, j.New("domain", "events", "directory", filepath.Join(h.root, "shared/events"), "op", "create", "input", j.New("title", "Appointment", "at", j.New("year", float64(at.Year()), "month", float64(at.Month()), "day", float64(at.Day()), "hour", float64(at.Hour()), "minute", float64(at.Minute()))))); err != nil {
		t.Fatal(err)
	}
	thinkingDevice(t, h, j.New("autonomy", j.New("user", j.New("enabled", true, "intervalMs", float64(600000), "minIdleMs", float64(0)))))
	scope := j.New("kind", "user", "userId", "user-1", "intervalMs", float64(600000), "minIdleMs", float64(0))
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	for range 2 {
		if ran, err := h.runAutonomy(ctx, scope, float64(time.Now().UnixMilli())); err != nil || !ran {
			t.Fatal("User reminder did not use ordinary native chat", ran, err)
		}
	}
	private, err := h.contextDocument(h.thinkingFields("user-1").Merge(j.New("sessionId", "system_autonomy_user_user-1")))
	if err != nil || requests.Load() != 2 || len(values(private.Get("messages"))) != 4 || !strings.Contains(string(j.Encode(private.Get("messages"))), "A user reminder") {
		t.Fatal("User cadence created another session or lost its ordinary history", private, requests.Load(), err)
	}
}

func TestThinkingBusyUsesTerminalCompletionEvenWithoutAssistantOutput(t *testing.T) {
	for _, status := range []string{"done", "error", "cancelled", "interrupted"} {
		t.Run(status, func(t *testing.T) {
			h, _ := nativeAutomationFixture(t)
			seedThinkingChat(t, h, "user-1", "empty-result", j.New(), 1000)
			for _, q := range []*j.Object{j.New("command", "create", "directory", filepath.Join(h.root, "users", "user-1", "chats"), "sessionId", "empty-result"), j.New("command", "finish", "status", status)} {
				if reply := h.liveRuns.Call(t.Context(), q.Merge(j.New("userId", "user-1", "id", "empty-turn"))); reply.Has("error") {
					t.Fatal(reply)
				}
			}
			run, err := h.liveRuns.Snapshot("user-1", "empty-turn")
			if err != nil {
				t.Fatal(err)
			}
			finished := contextNumber(run.Get("updatedAt"))
			for _, remaining := range []float64{1, 0} {
				state, err := h.agentBusyState(t.Context(), finished+600000-remaining, 600000)
				if err != nil || state.Get("busy") != (remaining > 0) || objectValue(state.Get("recentChat")).Get("latestMessageAt") != finished || objectValue(state.Get("recentChat")).Get("remainingMs") != remaining {
					t.Fatal("Quiet period ignored a terminal empty/failed turn", status, string(j.Encode(state)), string(j.Encode(run)), err)
				}
			}
		})
	}
}

func TestThinkingPrivateContinuationReturnsOneSourceBoundContributionWithoutVisibleReply(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		index := requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if index == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"First private exploration\"}}]}\n\ndata: [DONE]\n\n")
			return
		}
		if !strings.Contains(string(j.Encode(input.Get("messages"))), "First private exploration") {
			t.Error("The next private generation lost ordinary history", input)
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"selected-return\",\"type\":\"function\",\"function\":{\"name\":\"inner_thought_return\",\"arguments\":\"{\\\"content\\\":\\\"Selected source-bound reflection\\\"}\"}}]}}]}\n\ndata: [DONE]\n\n")
	})
	id := admitThinkingThought(t, h, "Explore then return only the selected contribution")
	fields := h.thinkingFields("user-1").Merge(j.New("sessionId", "origin"))
	before, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	for range 3 {
		if _, err := h.thoughtTick(ctx); err != nil {
			t.Fatal(err)
		}
	}
	after, err := h.contextDocument(fields)
	if err != nil || !j.DeepEqual(before.Get("messages"), after.Get("messages")) || requests.Load() != 2 || thoughtStateForTest(t, h, id).Get("status") != "returned" {
		t.Fatal("Private return changed visible source history or continued generating", err, after, requests.Load(), thoughtStateForTest(t, h, id))
	}
	contributions := values(objectValue(objectValue(after.Get("metadata")).Get("meta")).Get("innerContributions"))
	if len(contributions) != 1 || objectValue(contributions[0]).Get("id") != id || objectValue(contributions[0]).Get("text") != "Selected source-bound reflection" || objectValue(objectValue(contributions[0]).Get("source")).Get("userId") != "user-1" {
		t.Fatal("Returned reflection lost its exact source identity or delivered twice", contributions)
	}
	private, err := h.contextDocument(h.thinkingFields("clara").Merge(j.New("sessionId", id)))
	if err != nil || objectValue(private.Get("metadata")).Get("archived_at") == nil {
		t.Fatal("Returned private chat was not archived", private, err)
	}
	notifications, err := h.thinkingQuery(ctx, "user-1", "notification", j.New("command", "recent"))
	if err != nil || len(values(notifications)) != 0 {
		t.Fatal("Returning a private thought sent an unsolicited notification", notifications, err)
	}
}

func TestThinkingRunsWithoutBlockingVoiceReconciliation(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Native thought remains useful\"}}]}\n\ndata: [DONE]\n\n")
	})
	voice := make(chan struct{})
	var voiceStarted atomic.Bool
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		switch action {
		case "conversationChanges", "conversationReadChanged":
			t.Error("Native publication still requires a Node observer", action)
			<-ctx.Done()
			return nil, ctx.Err()
		case "voiceFocus":
			if voiceStarted.CompareAndSwap(false, true) {
				close(voice)
			}
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return original(ctx, action, user, args)
	}
	h.wakeVoiceListener()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	select {
	case <-voice:
	case <-ctx.Done():
		t.Fatal("Native voice reconciliation did not enter the held callback")
	}
	for range 100 {
		h.wakeVoiceListener()
	}
	h.voiceMu.Lock()
	pending := len(h.voiceWake)
	h.voiceMu.Unlock()
	if pending != 1 {
		t.Fatal("Stalled voice observer accumulated unbounded notifications", pending)
	}
	id := admitThinkingThought(t, h, "Do not depend on a legacy observer")
	if _, err := h.thoughtTick(ctx); err != nil || requests.Load() != 1 {
		t.Fatal("Stalled voice reconciliation blocked useful native work", err, requests.Load())
	}
	if thoughtStateForTest(t, h, id).Get("status") != "active" {
		t.Fatal("Native private result was not retained")
	}
	if _, err := h.conversationMutation(ctx, "user-1", h.thinkingFields("user-1").Merge(j.New("sessionId", "origin", "role", "assistant", "content", "Native visible result", "requestId", "native-visible")), "append"); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, raw := range h.activity.recent("user-1", 0) {
		event := objectValue(raw)
		found = found || event.Get("type") == "chat.read-state.updated" && objectValue(event.Get("event")).Get("sessionId") == "origin"
	}
	if !found {
		t.Fatal("Native publication lost read-state activity while voice reconciliation was stalled")
	}
}

func TestThinkingConversationPublicationRetainsOriginalScopedEventIdentity(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	seedThinkingChat(t, h, "user-2", "scoped", j.New(), 1000)
	args := j.New("fields", h.thinkingFields("user-2").Merge(j.New("sessionId", "scoped", "requestId", "accepted-once")), "result", j.New("changed", []any{"scoped"}, "readUpdated", []any{"scoped"}))
	for range 2 {
		if _, err := h.callback(t.Context(), "conversationChanges", "user-2", args); err != nil {
			t.Fatal(err)
		}
		// conversationWrite marks its retained request recovering on local replay.
		objectValue(args.Get("fields")).Set("recovering", true)
	}
	events := h.activity.recent("user-2", 0)
	if len(events) != 2 || objectValue(events[0]).Get("publicationId") != objectValue(events[1]).Get("publicationId") || !strings.HasPrefix(stringValue(objectValue(events[0]).Get("publicationId")), "user-2:conversation:") {
		t.Fatal("Retry allocated a second automation event identity", events)
	}
	if len(h.activity.recent("user-1", 0)) != 0 {
		t.Fatal("Native read-state publication leaked across profiles")
	}
}

func TestThinkingRejectedGenerationRecoversCompletionWithoutRepeatingInference(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		http.Error(w, "Generation unavailable", http.StatusBadRequest)
	})
	id := admitThinkingThought(t, h, "Retain rejected generation metadata through publication repair")
	var repair atomic.Bool
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && pending.Get("domain") == "thinking-runtime" && pending.Get("phase") == "complete" && !repair.Load() {
			return nil, errors.New("Completion metadata temporarily unavailable")
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := h.thoughtTick(ctx); err != nil || requests.Load() != 1 {
		t.Fatal("Failed model result was lost", err, requests.Load())
	}
	before := thoughtStateForTest(t, h, id)
	if before.Get("status") != "active" || stringValue(before.Get("lastRunId")) == "" || contextNumber(before.Get("failures")) != 0 {
		t.Fatal("Unpublished completion discarded admission or consumed failure", before)
	}
	repair.Store(true)
	if _, err := h.thoughtTick(ctx); err != nil || requests.Load() != 1 {
		t.Fatal("Recovery repeated rejected inference", err, requests.Load())
	}
	after := thoughtStateForTest(t, h, id)
	if after.Get("status") != "active" || after.Get("lastRunId") != before.Get("lastRunId") || contextNumber(after.Get("failures")) != 1 {
		t.Fatal("Recovered failure metadata differs from original generation", before, after)
	}
	if frames, err := h.thinkingFrames(ctx, "thought"); err != nil || len(frames) != 0 {
		t.Fatal("Recovered completion was not acknowledged", frames, err)
	}
}
