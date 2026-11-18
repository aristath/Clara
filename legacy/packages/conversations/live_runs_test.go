package conversations

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func liveCall(t *testing.T, h *LiveRuns, command string, fields ...any) *Object {
	t.Helper()
	q := New("command", command, "userId", "user-1", "id", "run").Merge(New(fields...))
	reply := h.Call(context.Background(), q)
	if reply.Has("error") {
		t.Fatalf("%s: %s", command, reply.Get("error"))
	}
	return reply
}

func newLiveTest(t *testing.T, effects LiveRunEffects) (*LiveRuns, string) {
	t.Helper()
	h := NewLiveRuns(&Owner{}, effects)
	t.Cleanup(h.Detach)
	root := chatRunTestRoot(t)
	liveCall(t, h, "create", "directory", root, "sessionId", "chat", "callId", "create")
	return h, root
}

func liveSnapshot(t *testing.T, h *LiveRuns, user, id string) *Object {
	t.Helper()
	state, err := h.Snapshot(user, id)
	if err != nil {
		t.Fatal(err)
	}
	return state
}

func liveResult(reply *Object) any { return reply.Get("value") }

func TestLiveRunsPublicationStartsANewBatchTimer(t *testing.T) {
	for _, command := range []string{"begin", "parts", "split", "retry"} {
		t.Run(command, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, _ := newLiveTest(t, LiveRunEffects{})
				defer h.Detach()
				liveCall(t, h, "text", "text", "Before boundary", "callId", "before")
				time.Sleep(40 * time.Millisecond)
				liveCall(t, h, command, "parts", []any{New("type", "tool_result", "id", "accepted", "name", "fixture", "result", "Saved")}, "start", 0, "attempt", 1, "callId", "boundary")
				liveCall(t, h, "text", "text", "After boundary", "callId", "after")
				time.Sleep(10 * time.Millisecond)
				synctest.Wait()
				state := liveSnapshot(t, h, "user-1", "run")
				if pending := arr(state.Get("pendingMessageEvents")); len(pending) != 1 || obj(pending[0]).Get("text") != "After boundary" {
					t.Fatal("previous batch timer published the next batch early", string(Encode(state)))
				}
				time.Sleep(40 * time.Millisecond)
				synctest.Wait()
				state = liveSnapshot(t, h, "user-1", "run")
				if len(arr(state.Get("pendingMessageEvents"))) != 0 || !strings.HasSuffix(str(state.Get("assistantContent")), "After boundary") {
					t.Fatal("new batch was not published at its own deadline", string(Encode(state)))
				}
			})
		})
	}
}

func TestLiveRunsExpiredTimerCannotTakeOverItsReplacement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, _ := newLiveTest(t, LiveRunEffects{})
		defer h.Detach()
		liveCall(t, h, "text", "text", "Before boundary")
		run := h.find("user-1", "run")
		run.mu.Lock()
		// The timer has fired but cannot acquire the run until the explicit
		// publication and its next batch have replaced it.
		time.Sleep(50 * time.Millisecond)
		if err := h.flush(run); err != nil {
			run.mu.Unlock()
			t.Fatal(err)
		}
		_, err := h.command(t.Context(), run, New("command", "text", "text", "After boundary"))
		run.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if state := liveSnapshot(t, h, "user-1", "run"); len(arr(state.Get("pendingMessageEvents"))) != 1 {
			t.Fatal("expired callback took over the replacement batch", string(Encode(state)))
		}
		time.Sleep(50 * time.Millisecond)
		synctest.Wait()
		if state := liveSnapshot(t, h, "user-1", "run"); state.Get("assistantContent") != "Before boundaryAfter boundary" || len(arr(state.Get("pendingMessageEvents"))) != 0 {
			t.Fatal("expired callback lost the replacement timer", string(Encode(state)))
		}
	})
}

func TestLiveRunsSteeringRestoresAcceptedMessagesAfterLostObservation(t *testing.T) {
	h, root := newLiveTest(t, LiveRunEffects{})
	before := liveSnapshot(t, h, "user-1", "run")
	content := New("version", 1, "parts", []any{New("type", "text", "text", "Use the onions")})
	direct := obj(liveResult(liveCall(t, h, "steer", "content", content, "callId", "direct")))
	receipted := obj(liveResult(liveCall(t, h, "steer", "content", content, "requestId", "request", "callId", "request-call")))
	if direct.Get("messageId") == nil || obj(receipted.Get("receipt")).Get("message_id") == nil {
		t.Fatal("steering did not persist its canonical message")
	}
	h.Detach()
	replacement := NewLiveRuns(h.owner, LiveRunEffects{})
	t.Cleanup(replacement.Detach)
	replacement.Restore(before)
	for _, call := range []string{"drain", "replayed-drain"} {
		messages := arr(liveResult(liveCall(t, replacement, "drain", "callId", "drain")))
		if len(messages) != 2 || obj(messages[0]).Get("messageId") != direct.Get("messageId") || obj(messages[1]).Get("messageId") != obj(receipted.Get("receipt")).Get("message_id") {
			t.Fatalf("%s lost accepted steering order: %s", call, Encode(messages))
		}
	}
	if messages := arr(liveResult(liveCall(t, replacement, "drain", "callId", "next-drain"))); len(messages) != 0 {
		t.Fatal("canonical steering receipts were delivered twice")
	}
	liveCall(t, replacement, "finish", "status", "done")
	retry := obj(liveResult(liveCall(t, replacement, "steer", "directory", root, "content", content, "requestId", "request", "callId", "request-retry")))
	if obj(retry.Get("receipt")).Get("message_id") != obj(receipted.Get("receipt")).Get("message_id") || retry.Get("message") != nil {
		t.Fatal("completed-run receipt retry admitted another steer", string(Encode(retry)))
	}
}

func TestLiveRunsSteeringAndCompletionShareOneAdmissionBoundary(t *testing.T) {
	for range 12 {
		h, root := newLiveTest(t, LiveRunEffects{})
		gate := make(chan struct{})
		results := make(chan *Object, 2)
		go func() {
			<-gate
			results <- h.Call(context.Background(), New("command", "steer", "userId", "user-1", "id", "run", "callId", "steer", "content", New("version", 1, "parts", []any{New("type", "text", "text", "Accepted or absent")})))
		}()
		go func() {
			<-gate
			results <- h.Call(context.Background(), New("command", "finish", "userId", "user-1", "id", "run", "status", "done"))
		}()
		close(gate)
		first, second := <-results, <-results
		if first.Has("error") || second.Has("error") {
			t.Fatal(first, second)
		}
		state := liveSnapshot(t, h, "user-1", "run")
		document, err := Read(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		users := 0
		for _, value := range arr(obj(document.Get("chat")).Get("messages")) {
			if obj(value).Get("role") == "user" && strings.HasPrefix(str(obj(value).Get("request_id")), liveSteerPrefix("run")) {
				users++
			}
		}
		if users != len(arr(state.Get("steeringQueue"))) || users > 1 {
			t.Fatal("persisted input escaped native steering admission", users, string(Encode(state)))
		}
	}
}

func TestLiveRunsPhysicalHostReplacementPreservesPendingOutputAndReopensAdmission(t *testing.T) {
	h := NewLiveRuns(&Owner{}, LiveRunEffects{})
	t.Cleanup(h.Detach)
	root := chatRunTestRoot(t)
	if err := h.BindHost(context.Background(), "original"); err != nil {
		t.Fatal(err)
	}
	liveCall(t, h, "create", "directory", root, "sessionId", "chat", "executionHost", "original")
	liveCall(t, h, "text", "text", "Useful pending answer")
	if err := h.BindHost(context.Background(), "original"); err != nil {
		t.Fatal(err)
	}
	if liveSnapshot(t, h, "user-1", "run").Get("status") != "running" {
		t.Fatal("same physical host lost its model lifetime")
	}
	liveCall(t, h, "stop-admission")
	if err := h.BindHost(context.Background(), "replacement"); err != nil {
		t.Fatal(err)
	}
	state := liveSnapshot(t, h, "user-1", "run")
	if state.Get("status") != "interrupted" || state.Get("assistantContent") != "Useful pending answer" {
		t.Fatal("host replacement lost accepted output", string(Encode(state)))
	}
	document, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	message := messageByID(obj(document.Get("chat")), state.Get("assistantMessageId"))
	if displayChatContent(message.Get("content")) != "Useful pending answer" || message.Get("state") != "final" {
		t.Fatal("interrupted output was not durably finalized")
	}
	liveCall(t, h, "create", "id", "next", "directory", root, "sessionId", "chat", "executionHost", "replacement")
	stale := h.Call(context.Background(), New("command", "text", "userId", "user-1", "id", "next", "executionHost", "original", "text", "stale"))
	if !stale.Has("error") {
		t.Fatal("replaced physical host still mutated live runs")
	}
}

func TestLiveRunsBackgroundAdmissionRechecksArchivePrivacyAndNewerInputBeforeCreatingReply(t *testing.T) {
	for _, condition := range []string{"archived", "locked", "queued"} {
		t.Run(condition, func(t *testing.T) {
			root := chatRunTestRoot(t)
			row, err := Read(root, "chat")
			if err != nil {
				t.Fatal(err)
			}
			chat := obj(row.Get("chat"))
			metadata := obj(chat.Get("metadata"))
			if condition == "archived" {
				metadata.Set("archived_at", 1000)
			}
			if condition == "locked" {
				metadata.Ensure("meta").Set("privacy", New("private", true))
			}
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			h := NewLiveRuns(&Owner{}, LiveRunEffects{})
			t.Cleanup(h.Detach)
			if condition == "queued" {
				if _, err := h.ownerQuery(New("op", "autonomy", "action", "queue", "command", "accept", "directory", root, "sessionId", "chat", "userId", "user-1", "requestId", "newer", "content", `{"version":1,"parts":[{"type":"text","text":"Newer input"}]}`, "options", "{}", "now", 1000)); err != nil {
					t.Fatal(err)
				}
			}
			before := chatRunTestBytes(t, root)
			reply := h.Call(context.Background(), New("command", "create", "id", "background", "sessionId", "chat", "userId", "user-1", "directory", root, "requireIdleQueue", true))
			if reply.Get("code") != "chat_run_busy" || string(before) != string(chatRunTestBytes(t, root)) {
				t.Fatal("background admission changed history after eligibility was lost", reply)
			}
			if state, err := h.Snapshot("user-1", "background"); err != nil || state != nil {
				t.Fatal("rejected background run retained a reservation", state, err)
			}
		})
	}
}

func TestLiveRunsMissingDestinationSettlesWithoutPublishingOrRetryingDiscardedText(t *testing.T) {
	h, root := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "text", "text", "Discarded after the user removed its destination")
	state := liveSnapshot(t, h, "user-1", "run")
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	kept := []any{}
	for _, value := range arr(chat.Get("messages")) {
		if obj(value).Get("id") != state.Get("assistantMessageId") {
			kept = append(kept, value)
		}
	}
	chat.Set("messages", kept)
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	liveCall(t, h, "finish", "status", "done")
	state = liveSnapshot(t, h, "user-1", "run")
	if state.Get("status") != "error" || len(arr(state.Get("pendingMessageEvents"))) != 0 {
		t.Fatal("missing destination kept an unsavable finishing batch", string(Encode(state)))
	}
	for _, value := range arr(state.Get("streamEvents")) {
		if obj(value).Get("type") == "text" {
			t.Fatal("unsaved text was broadcast")
		}
	}
	r := h.find("user-1", "run")
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.timer != nil {
		t.Fatal("terminal run retained a flush retry timer")
	}
}

func TestLiveRunsFailureAdmissionRechecksEventsAndExactOriginsWithoutAllocatingRejectedReplies(t *testing.T) {
	for _, condition := range []string{"eligible", "acknowledged", "not-due", "live-cancelled", "saved-cancelled", "shutdown", "different-event", "different-owner"} {
		t.Run(condition, func(t *testing.T) {
			h, root := newLiveTest(t, LiveRunEffects{})
			if condition == "live-cancelled" || condition == "shutdown" {
				liveCall(t, h, "abort", "shutdown", condition == "shutdown")
			}
			status := "done"
			if condition == "saved-cancelled" {
				status = "cancelled"
			}
			liveCall(t, h, "finish", "status", status, "now", 1000)
			if condition == "saved-cancelled" {
				if _, err := h.Cleanup(context.Background(), 1000+10*60*1000+1); err != nil {
					t.Fatal(err)
				}
			}
			row, err := Read(root, "chat")
			if err != nil {
				t.Fatal(err)
			}
			chat := obj(row.Get("chat"))
			event := New("id", 7, "jobId", "accepted", "sessionId", "chat", "kind", "failure", "status", "queued", "nextAttemptAt", 0)
			owner := New("userId", "user-1", "sessionId", "chat", "runId", "run")
			if condition == "acknowledged" {
				event.Set("status", "done")
			}
			if condition == "not-due" {
				event.Set("nextAttemptAt", 6000)
			}
			if condition == "different-event" {
				event.Set("id", 8)
			}
			if condition == "different-owner" {
				owner.Set("userId", "other")
			}
			chat.Set("actions", New("accepted", New("meta", New("id", "accepted", "owner", owner, "event", event))))
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			before := chatRunTestBytes(t, root)
			reply := h.Call(context.Background(), New("command", "create", "id", "continuation", "userId", "user-1", "sessionId", "chat", "directory", root, "now", 5000, "requireIdleQueue", true, "toolFailureIds", []any{"7"}))
			if condition == "eligible" || condition == "shutdown" {
				if reply.Has("error") {
					t.Fatal("eligible accepted completion was rejected", reply)
				}
			} else if reply.Get("code") != "chat_run_busy" || string(before) != string(chatRunTestBytes(t, root)) {
				t.Fatal("stale failure plan created a reply or lost its source event", condition, reply)
			}
		})
	}
}

func TestLiveRunsEphemeralHistoryOutlivesReplayAndRestoresWithoutRetainingOutput(t *testing.T) {
	var retained *Object
	h := NewLiveRuns(&Owner{}, LiveRunEffects{Retain: func(_ context.Context, state *Object) error { retained = obj(clone(state)); return nil }})
	defer h.Detach()
	liveCall(t, h, "create", "sessionId", "", "now", 1000)
	liveCall(t, h, "text", "text", "Output whose replay can expire")
	liveCall(t, h, "finish", "status", "cancelled", "now", 2000)
	before, err := h.EphemeralRecord("user-1", "run")
	if err != nil || before.Get("updatedAt") != float64(2000) {
		t.Fatal("ephemeral completion was not recorded", before, err)
	}
	if _, err := h.Cleanup(context.Background(), 2000+10*60*1000+1); err != nil {
		t.Fatal(err)
	}
	if state, err := h.Snapshot("user-1", "run"); state != nil || err != nil {
		t.Fatal("expired replay was retained", state, err)
	}
	if strings.Contains(string(Encode(retained)), "Output whose replay") || retained.Has("streamEvents") {
		t.Fatal("compact history retained the expired transcript")
	}
	after, err := h.EphemeralRecord("user-1", "run")
	if err != nil || string(Encode(before)) != string(Encode(after)) {
		t.Fatal("replay expiry lost its small history record", after, err)
	}
	replacement := NewLiveRuns(&Owner{}, LiveRunEffects{})
	defer replacement.Detach()
	replacement.Restore(retained)
	after, err = replacement.EphemeralRecord("user-1", "run")
	if err != nil || string(Encode(before)) != string(Encode(after)) {
		t.Fatal("Go-only replacement lost compact history", after, err)
	}
	if other, _ := replacement.EphemeralRecord("other", "run"); other != nil {
		t.Fatal("compact history escaped its profile")
	}
	facts := replacement.cancellationFacts("user-1")
	if len(facts) != 1 || obj(facts[0]).Get("status") != "cancelled" {
		t.Fatal("an expired cancelled origin became eligible for automatic continuation")
	}
}

func TestLiveRunsPublishesSavedContentInOrderAndReplaysToIndependentObservers(t *testing.T) {
	h, root := newLiveTest(t, LiveRunEffects{})
	initial, first, leave, err := h.Watch("user-1", "run")
	if err != nil {
		t.Fatal(err)
	}
	_, second, leaveSecond, err := h.Watch("user-1", "run")
	if err != nil {
		t.Fatal(err)
	}
	defer leaveSecond()
	if initial.Get("status") != "running" || len(arr(initial.Get("streamEvents"))) != 0 {
		t.Fatal("incorrect initial replay")
	}
	leave()
	leave() // Observer cleanup is idempotent.
	text := liveCall(t, h, "text", "text", "Hello ", "callId", "text")
	if len(arr(obj(text.Get("run")).Get("streamEvents"))) != 0 || len(arr(obj(text.Get("run")).Get("pendingMessageEvents"))) != 1 {
		t.Fatal("unflushed content was exposed as a committed event")
	}
	liveCall(t, h, "parts", "parts", []any{New("type", "tool_result", "id", "accepted", "name", "fixture", "result", "Saved action")}, "callId", "parts")
	select {
	case <-second:
	case <-time.After(3 * time.Second):
		t.Fatal("connected observer did not wake")
	}
	select {
	case <-first:
		t.Fatal("disconnected observer was notified")
	default:
	}
	liveCall(t, h, "finish", "status", "done", "callId", "finish")
	snapshot := liveSnapshot(t, h, "user-1", "run")
	events := arr(snapshot.Get("streamEvents"))
	if len(events) != 2 || obj(events[0]).Get("text") != "Hello " || obj(events[1]).Get("id") != "accepted" || snapshot.Get("assistantContent") != "Hello " || snapshot.Get("status") != "done" {
		t.Fatal("event order or completed content changed", string(Encode(snapshot)))
	}
	document, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	message := messageByID(obj(document.Get("chat")), snapshot.Get("assistantMessageId"))
	parts := arr(obj(message.Get("content")).Get("parts"))
	if message.Get("state") != "final" || len(parts) != 2 || obj(parts[1]).Get("id") != "accepted" {
		t.Fatal("streamed completion was not saved to the canonical message")
	}
	before := chatRunTestBytes(t, root)
	liveCall(t, h, "text", "text", "Late", "callId", "late")
	if string(before) != string(chatRunTestBytes(t, root)) {
		t.Fatal("late output changed completed chat")
	}
}

func TestLiveRunsLostAcknowledgementDoesNotRepeatTextSplitOrDrainedSteering(t *testing.T) {
	h, _ := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "text", "text", "Once", "callId", "chunk")
	liveCall(t, h, "text", "text", "Once", "callId", "chunk")
	liveCall(t, h, "enqueue", "message", New("messageId", "3", "createdAt", 1, "content", New("version", 1, "parts", []any{})), "callId", "steer")
	liveCall(t, h, "enqueue", "message", New("messageId", 3, "createdAt", 1), "callId", "steer-again")
	first := liveResult(liveCall(t, h, "drain", "callId", "drain"))
	repeated := liveResult(liveCall(t, h, "drain", "callId", "drain"))
	if len(arr(first)) != 1 || len(arr(repeated)) != 1 || num(obj(arr(first)[0]).Get("messageId")) != 3 {
		t.Fatal("steering deduplication or consumed-message acknowledgement changed")
	}
	rootID := liveSnapshot(t, h, "user-1", "run").Get("rootAssistantMessageId")
	split := liveResult(liveCall(t, h, "split", "callId", "split"))
	replayed := liveResult(liveCall(t, h, "split", "callId", "split"))
	snapshot := liveSnapshot(t, h, "user-1", "run")
	if num(split) != num(replayed) || num(split) == num(rootID) || num(snapshot.Get("rootAssistantMessageId")) != num(rootID) || snapshot.Get("assistantContent") != "" {
		t.Fatal("split acknowledgement created another row or moved the stream root")
	}
	if events := arr(snapshot.Get("streamEvents")); len(events) != 1 || obj(events[0]).Get("text") != "Once" {
		t.Fatal("text was repeated while reconciling a lost acknowledgement")
	}
}

func TestLiveRunsSplitRecoversTheCanonicalCreationTime(t *testing.T) {
	h := NewLiveRuns(&Owner{}, LiveRunEffects{})
	t.Cleanup(h.Detach)
	root := chatRunTestRoot(t)
	liveCall(t, h, "create", "directory", root, "sessionId", "chat", "now", 1000)
	liveCall(t, h, "parts", "parts", []any{New("type", "tool_result", "id", "accepted", "name", "fixture", "result", "Saved output")})
	run := h.find("user-1", "run")
	run.mu.Lock()
	// The canonical split committed, but its acknowledgement never reached
	// the live state. Its retry may arrive in a different clock second.
	saved, err := h.transition(run, "split", New("events", run.currentEvents(), "now", 2000))
	run.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	id := liveResult(liveCall(t, h, "split", "now", 3000))
	state := liveSnapshot(t, h, "user-1", "run")
	if id != saved.Get("messageId") || state.Get("assistantMessageCreatedAt") != saved.Get("createdAt") {
		t.Fatal("Split retry replaced its canonical assistant identity", string(Encode(state)), string(Encode(saved)))
	}
	liveCall(t, h, "text", "text", "Continued after the saved tool result")
	liveCall(t, h, "finish", "status", "done", "now", 4000)
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	message := messageByID(obj(row.Get("chat")), id)
	if message.Get("created_at") != saved.Get("createdAt") || message.Get("state") != "final" || str(obj(arr(obj(message.Get("content")).Get("parts"))[0]).Get("text")) != "Continued after the saved tool result" {
		t.Fatal("Recovered split could not finish its original destination", string(Encode(message)))
	}
}

func TestLiveRunsRetryKeepsAcceptedActionsAndStableCursors(t *testing.T) {
	h, _ := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "parts", "parts", []any{New("type", "tool_result", "id", "accepted", "name", "fixture", "result", "Saved")})
	start := liveResult(liveCall(t, h, "begin"))
	liveCall(t, h, "text", "text", "Discard me")
	liveCall(t, h, "parts", "parts", []any{})
	liveCall(t, h, "retry", "start", start, "attempt", 1)
	snapshot := liveSnapshot(t, h, "user-1", "run")
	events := arr(snapshot.Get("streamEvents"))
	if len(events) != 3 || obj(events[0]).Get("id") != "accepted" || obj(events[1]).Get("text") != "" || obj(events[2]).Get("type") != "retry" || snapshot.Get("assistantContent") != "" {
		t.Fatal("retry lost accepted output or changed replay positions", string(Encode(snapshot)))
	}
	content := obj(obj(events[2]).Get("content"))
	if parts := arr(content.Get("parts")); len(parts) != 1 || obj(parts[0]).Get("id") != "accepted" {
		t.Fatal("retry checkpoint did not retain the accepted result")
	}
}

func TestLiveRunsRetryRollsBackProseBeforeIdempotentReplay(t *testing.T) {
	for _, flush := range []bool{false, true} {
		h, root := newLiveTest(t, LiveRunEffects{})
		accepted := New("type", "tool_result", "id", "accepted", "name", "fixture", "result", "Saved")
		liveCall(t, h, "parts", "parts", []any{accepted})
		start := liveResult(liveCall(t, h, "begin"))
		liveCall(t, h, "text", "text", "Discard this prose")
		if flush {
			liveCall(t, h, "parts", "parts", []any{})
		}
		liveCall(t, h, "retry", "start", start, "attempt", 1)
		snapshot := liveSnapshot(t, h, "user-1", "run")
		events := arr(snapshot.Get("streamEvents"))
		parts := obj(obj(events[len(events)-1]).Get("content")).Get("parts")
		if snapshot.Get("assistantContent") != "" || !j.DeepEqual(parts, []any{accepted}) || len(arr(snapshot.Get("pendingMessageEvents"))) != 0 {
			t.Fatal("retry lost accepted work or retained discarded prose", flush, snapshot)
		}
		before := string(chatRunTestBytes(t, root))
		liveCall(t, h, "retry", "start", start, "attempt", 2)
		if string(chatRunTestBytes(t, root)) != before {
			t.Fatal("identical retry republished unchanged canonical content", flush)
		}
	}
}

func TestLiveRunsRetainCallbackCanReadStateWithoutDeadlockingAndHidesUnretainedEvents(t *testing.T) {
	var h *LiveRuns
	var fail atomic.Bool
	retained := make(chan *Object, 16)
	h = NewLiveRuns(&Owner{}, LiveRunEffects{Retain: func(_ context.Context, state *Object) error {
		_, _ = h.Snapshot("user-1", "run")
		if fail.Load() {
			return errors.New("surviving host unavailable")
		}
		retained <- obj(clone(state))
		return nil
	}})
	defer h.Detach()
	liveCall(t, h, "create", "sessionId", "", "callId", "create")
	<-retained
	fail.Store(true)
	q := New("command", "text", "id", "run", "userId", "user-1", "text", "Saved once", "callId", "chunk")
	if reply := h.Call(context.Background(), q); reply.Get("storage") != true {
		t.Fatal("failed observation was acknowledged")
	}
	if len(arr(liveSnapshot(t, h, "user-1", "run").Get("streamEvents"))) != 0 {
		t.Fatal("unretained events became visible")
	}
	fail.Store(false)
	if reply := h.Call(context.Background(), q); reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	if state := liveSnapshot(t, h, "user-1", "run"); state.Get("assistantContent") != "Saved once" || len(arr(state.Get("streamEvents"))) != 1 {
		t.Fatal("retry repeated the accepted operation")
	}
}

func TestLiveRunsRestoreAcceptedPendingBatchAcrossOwnerReplacement(t *testing.T) {
	var mu sync.Mutex
	var state *Object
	effects := LiveRunEffects{Retain: func(_ context.Context, incoming *Object) error {
		mu.Lock()
		defer mu.Unlock()
		if state == nil || num(incoming.Get("version")) > num(state.Get("version")) {
			state = obj(clone(incoming))
		}
		return nil
	}}
	h, root := newLiveTest(t, effects)
	reply := liveCall(t, h, "text", "text", "Retained partial", "callId", "chunk")
	h.Detach()
	restoredOwner := &Owner{}
	restoredOwner.Observe(h.owner.Checkpoint())
	replacement := NewLiveRuns(restoredOwner, effects)
	defer replacement.Detach()
	replacement.Restore(obj(reply.Get("run")))
	liveCall(t, replacement, "text", "text", "Retained partial", "callId", "chunk")
	liveCall(t, replacement, "finish", "status", "done", "callId", "finish")
	snapshot := liveSnapshot(t, replacement, "user-1", "run")
	if snapshot.Get("assistantContent") != "Retained partial" || len(arr(snapshot.Get("streamEvents"))) != 1 || snapshot.Get("status") != "done" {
		t.Fatal("replacement repeated or lost accepted pending output")
	}
	document, err := Read(root, "chat")
	if err != nil || messageByID(obj(document.Get("chat")), snapshot.Get("assistantMessageId")).Get("state") != "final" {
		t.Fatal("replacement did not complete the canonical row", err)
	}
}

func TestLiveRunsRecoverUnavailableStorageWithoutCancellingAnotherRun(t *testing.T) {
	h, root := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "text", "text", "Preserve me", "callId", "chunk")
	displaced := filepath.Join(t.TempDir(), "original")
	if err := os.Rename(root, displaced); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(displaced, root) })
	q := New("command", "finish", "userId", "user-1", "id", "run", "status", "done", "callId", "finish")
	if reply := h.Call(context.Background(), q); reply.Get("storage") != true {
		t.Fatal("missing known chat storage was treated as empty", string(Encode(reply)))
	}
	liveCall(t, h, "create", "id", "other", "sessionId", "", "callId", "other")
	liveCall(t, h, "text", "id", "other", "text", "Healthy")
	liveCall(t, h, "finish", "id", "other", "status", "done")
	if liveSnapshot(t, h, "user-1", "other").Get("assistantContent") != "Healthy" {
		t.Fatal("unavailable conversation blocked independent work")
	}
	if err := os.Rename(displaced, root); err != nil {
		t.Fatal(err)
	}
	if reply := h.Call(context.Background(), q); reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	if state := liveSnapshot(t, h, "user-1", "run"); state.Get("status") != "done" || state.Get("assistantContent") != "Preserve me" {
		t.Fatal("pending completion was lost during storage recovery")
	}
}

func TestLiveRunsExactUserAndRunCancellationDoesNotCancelNewerRun(t *testing.T) {
	h, _ := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "create", "id", "newer", "sessionId", "")
	if liveSnapshot(t, h, "other-user", "run") != nil {
		t.Fatal("run was visible across profiles")
	}
	if reply := h.Call(context.Background(), New("command", "abort", "userId", "other-user", "id", "run")); reply.Get("run") != nil {
		t.Fatal("another profile could cancel the run")
	}
	if liveResult(liveCall(t, h, "abort")) != true || liveSnapshot(t, h, "user-1", "newer").Get("aborted") == true || liveSnapshot(t, h, "user-1", "run").Get("aborted") != true {
		t.Fatal("cancellation did not target the exact original run")
	}
}

func TestLiveRunsMissingObservationIsUnavailableRatherThanAbsent(t *testing.T) {
	h := NewLiveRuns(&Owner{}, LiveRunEffects{Retain: func(context.Context, *Object) error {
		return errors.New("observation unavailable")
	}})
	defer h.Detach()
	q := New("command", "create", "userId", "user-1", "id", "run", "sessionId", "")
	if h.Call(context.Background(), q).Get("storage") != true {
		t.Fatal("unretained registration was acknowledged")
	}
	if state, err := h.Snapshot("user-1", "run"); state != nil || err == nil {
		t.Fatal("unavailable accepted run was presented as absent")
	}
	if state, err := h.Snapshot("other", "run"); state != nil || err != nil {
		t.Fatal("missing profile run was confused with another user's unavailable run")
	}
}

func TestLiveRunsShutdownAdmissionStillAllowsPendingCompletionToRecover(t *testing.T) {
	h, root := newLiveTest(t, LiveRunEffects{})
	liveCall(t, h, "text", "text", "Keep the accepted reply", "callId", "chunk")
	_, wake, leave, err := h.Watch("user-1", "run")
	if err != nil {
		t.Fatal(err)
	}
	defer leave()
	displaced := filepath.Join(t.TempDir(), "original")
	if err := os.Rename(root, displaced); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(displaced, root) })
	q := New("command", "finish", "userId", "user-1", "id", "run", "status", "done", "callId", "finish")
	if reply := h.Call(context.Background(), q); reply.Get("storage") != true {
		t.Fatal("pending completion did not wait for its known storage")
	}
	liveCall(t, h, "stop-admission")
	if reply := h.Call(context.Background(), New("command", "create", "userId", "user-1", "id", "late", "sessionId", "")); !reply.Has("error") {
		t.Fatal("shutdown admitted another model run")
	}
	if err := os.Rename(displaced, root); err != nil {
		t.Fatal(err)
	}
	deadline := time.NewTimer(4 * time.Second)
	defer deadline.Stop()
	for {
		if state := liveSnapshot(t, h, "user-1", "run"); state.Get("status") == "done" {
			if state.Get("assistantContent") != "Keep the accepted reply" {
				t.Fatal("completion discarded accepted content")
			}
			return
		}
		select {
		case <-wake:
		case <-deadline.C:
			t.Fatal("native recovery stopped when shutdown closed admission")
		}
	}
}

func TestLiveRunsOutOfOrderObservationRepliesCannotRollBackPublishedState(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var hold atomic.Bool
	h := NewLiveRuns(&Owner{}, LiveRunEffects{Retain: func(_ context.Context, state *Object) error {
		if hold.Load() && state.Get("phase") == "responding" {
			close(entered)
			<-release
		}
		return nil
	}})
	defer h.Detach()
	liveCall(t, h, "create", "sessionId", "")
	hold.Store(true)
	finished := make(chan *Object, 1)
	go func() {
		finished <- h.Call(context.Background(), New("command", "phase", "userId", "user-1", "id", "run", "phase", "responding", "callId", "earlier"))
	}()
	<-entered
	liveCall(t, h, "phase", "phase", "preparing", "callId", "later")
	close(release)
	if reply := <-finished; reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	if liveSnapshot(t, h, "user-1", "run").Get("phase") != "preparing" {
		t.Fatal("late observation acknowledgement replaced a newer state")
	}
}
