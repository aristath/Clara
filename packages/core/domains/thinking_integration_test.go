package domains

import (
	"context"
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

func admitThinkingThought(t *testing.T, h *Handler, content string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1", "chats"), 0700); err != nil {
		t.Fatal(err)
	}
	fields := seedThoughtSource(t, h.root, content)
	start := invokeUntilCompleted(t, h, t.Context(), "user-1", "inner_thought_start", j.New("content", content), fields)
	id := stringValue(objectValue(objectValue(start.Get("result")).Get("data")).Get("session_id"))
	if start.Has("error") || id == "" {
		t.Fatal("Canonical thought admission failed", start)
	}
	return id
}

func TestThinkingPrivateGenerationUsesOrdinaryNativeChatWithoutVisibleSourceOutput(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, input *j.Object) {
		requests.Add(1)
		if r.Header.Get("x-inference-priority") != "background" || !strings.Contains(string(j.Encode(input.Get("messages"))), "Original private question") {
			t.Error("Private generation lost its model route or source prompt", input, r.Header)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Private reflection α🐾\"}}]}\n\ndata: [DONE]\n\n")
	})
	id := admitThinkingThought(t, h, "Original private question")
	source := filepath.Join(h.root, "users", "user-1", "chats", "origin.md")
	before, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := h.thoughtTick(ctx); err != nil {
		t.Fatal("Native private generation did not settle", err)
	}
	private, err := h.contextDocument(h.thinkingFields("clara").Merge(j.New("sessionId", id)))
	if err != nil || !strings.Contains(string(j.Encode(private.Get("messages"))), "Private reflection α🐾") || requests.Load() != 1 {
		t.Fatal("Private output was lost or inference repeated", private, err, requests.Load())
	}
	after, err := os.ReadFile(source)
	if err != nil || string(before) != string(after) {
		t.Fatal("A private generation produced unsolicited source output", err)
	}
	if frames, err := h.thinkingFrames(ctx, "thought"); err != nil || len(frames) != 0 {
		t.Fatal("Settled private work retained an unacknowledged observer", frames, err)
	}
}

func TestThinkingQuiescenceDrainsAcceptedThoughtBeforeStopping(t *testing.T) {
	accepted, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		if requests.Add(1) == 1 {
			close(accepted)
		}
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("Quiescence cancelled useful inference")
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Retained during drain\"}}]}\n\ndata: [DONE]\n\n")
	})
	id := admitThinkingThought(t, h, "Finish this private thought before stopping")
	h.StartThinking()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	select {
	case <-accepted:
	case <-ctx.Done():
		t.Fatal("Native timer did not start the accepted thought")
	}
	stopped := make(chan struct{})
	go func() { h.stopThinking(false); close(stopped) }()
	h.thinkingMu.Lock()
	work := h.thinking
	h.thinkingMu.Unlock()
	select {
	case <-work.stop:
	case <-ctx.Done():
		t.Fatal("Quiescence did not stop future timer admissions")
	}
	select {
	case <-stopped:
		t.Fatal("Quiescence abandoned useful accepted inference")
	default:
	}
	unblock()
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal("Native quiescence did not finish after publication")
	}
	private, err := h.contextDocument(h.thinkingFields("clara").Merge(j.New("sessionId", id)))
	if err != nil || requests.Load() != 1 || !strings.Contains(string(j.Encode(private.Get("messages"))), "Retained during drain") {
		t.Fatal("Quiescence lost or repeated its useful result", private, err, requests.Load())
	}
}

func TestThinkingFollowUpWaitsForWholeSourceTurnAndLaunchesOnce(t *testing.T) {
	var requests atomic.Int32
	continued, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		index := requests.Add(1)
		if index == 2 {
			close(continued)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if index == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"follow-once\",\"type\":\"function\",\"function\":{\"name\":\"chat_follow_up\",\"arguments\":\"{\\\"seconds\\\":0}\"}}]}}]}\n\n")
		} else {
			fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Answer %d\"}}]}\n\n", index)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	})
	seedThinkingChat(t, h, "user-1", "chat", j.New(), 1000)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := h.startPersistentChat(ctx, "user-1", "source-turn", j.New("sessionId", "chat", "messages", []any{j.New("role", "user", "content", "Original conversation")})); err != nil {
		t.Fatal(err)
	}
	select {
	case <-continued:
	case <-ctx.Done():
		t.Fatal("Source tool continuation did not start")
	}
	if _, err := h.followUpTick(ctx); err != nil || requests.Load() != 2 {
		t.Fatal("Follow-up ran before the whole originating turn finished", err, requests.Load())
	}
	h.StartThinking()
	unblock()
	if err := h.waitChatRun(ctx, "user-1", "source-turn"); err != nil {
		t.Fatal(err)
	}
	// Actual application timers observe completion without a browser or a TS
	// run-completion listener. Manual replays below only verify deduplication.
	for requests.Load() < 3 {
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Native timer did not launch the accepted follow-up")
		}
	}
	if err := h.waitChatSession(ctx, "user-1", "chat"); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if _, err := h.followUpTick(ctx); err != nil {
			t.Fatal(err)
		}
		if err := h.waitChatSession(ctx, "user-1", "chat"); err != nil {
			t.Fatal(err)
		}
	}
	chat, err := h.contextDocument(h.thinkingFields("user-1").Merge(j.New("sessionId", "chat")))
	if err != nil || requests.Load() != 3 || !strings.Contains(string(j.Encode(chat.Get("messages"))), "Answer 3") {
		t.Fatal("Accepted follow-up was lost or repeated", requests.Load(), chat, err)
	}
}

func TestThinkingGenericAutonomySettlesWholeNativeCycle(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		requests.Add(1)
		if r.Header.Get("x-inference-priority") != "background" {
			t.Error("Autonomy used a foreground model route", r.Header)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Autonomous private reflection\"}}]}\n\ndata: [DONE]\n\n")
	})
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	scope := j.New("kind", "generic", "userId", "clara", "intervalMs", float64(600000), "minIdleMs", float64(0))
	ran, err := h.runAutonomy(ctx, scope, float64(time.Now().UnixMilli()))
	if err != nil || !ran || requests.Load() != 1 {
		t.Fatal("Native autonomy did not run its accepted cycle", ran, requests.Load(), err)
	}
	value, err := h.thinkingQuery(ctx, "clara", "schedule", j.New("command", "read", "scope", scope, "directory", filepath.Join(h.root, "users", "clara")))
	record := objectValue(value)
	if err != nil || record.Get("cycle") != nil || contextNumber(record.Get("completedAt")) <= 0 || contextNumber(record.Get("nextWakeAt")) <= contextNumber(record.Get("completedAt")) {
		t.Fatal("Native cycle did not publish completion and rest", record, err)
	}
	if frames, err := h.thinkingFrames(ctx, "autonomy"); err != nil || len(frames) != 0 {
		t.Fatal("Settled autonomy retained an unacknowledged observer", frames, err)
	}
}

func TestThinkingQuiescenceDrainsAcceptedFollowUpChatAfterItsTimerReturns(t *testing.T) {
	accepted, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		close(accepted)
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("Quiescence cancelled an accepted follow-up")
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Follow-up settled before handover\"}}]}\n\ndata: [DONE]\n\n")
	})
	seedThinkingChat(t, h, "user-1", "follow-up", j.New(), 1000)
	h.StartThinking()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := h.startThinkingChat(ctx, "user-1", "accepted-follow-up", j.New("sessionId", "follow-up", "followUp", true, "messages", []any{})); err != nil {
		t.Fatal(err)
	}
	select {
	case <-accepted:
	case <-ctx.Done():
		t.Fatal("Accepted follow-up did not enter its model")
	}
	h.thinkingMu.Lock()
	work := h.thinking
	h.thinkingMu.Unlock()
	stopped := make(chan struct{})
	go func() { h.stopThinking(false); close(stopped) }()
	select {
	case <-work.stop:
	case <-ctx.Done():
		t.Fatal("Quiescence did not stop timer admissions")
	}
	select {
	case <-stopped:
		t.Fatal("Quiescence ignored a model still owned by ordinary chat")
	default:
	}
	unblock()
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal("Follow-up did not finish its handover")
	}
	state, err := h.liveRuns.Snapshot("user-1", "accepted-follow-up")
	if err != nil || state.Get("status") != "done" || !strings.Contains(stringValue(state.Get("assistantContent")), "Follow-up settled before handover") {
		t.Fatal("Useful follow-up output was lost", state, err)
	}
	if frame, err := h.retainedChat(ctx, "user-1", "accepted-follow-up"); err != nil || frame != nil {
		t.Fatal("Quiescence returned before accepted receipt cleanup", frame, err)
	}
}
