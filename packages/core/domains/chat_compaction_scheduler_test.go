package domains

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeCompactorOpensOnlySelectedChatsAndReusesSummaries(t *testing.T) {
	calls := 0
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Short."), "finish_reason", "stop")}))
	})
	entry := compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}
	if err := c.tick(1000); err != nil || calls != 0 {
		t.Fatal("unscheduled chat was backfilled", err, calls)
	}
	for range 2 {
		if err := c.schedule(entry); err != nil {
			t.Fatal(err)
		}
	}
	for range 3 {
		if err := c.tick(1000); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatal("open did not respect completed boundary", calls)
	}
	restarted := newChatCompactor(c.h)
	defer restarted.stop()
	for range 2 {
		if err := restarted.schedule(entry); err != nil {
			t.Fatal(err)
		}
	}
	if err := restarted.tick(2000); err != nil || calls != 2 {
		t.Fatal("reopened chat regenerated accepted summaries", err, calls)
	}
}

func TestNativeCompactorPrioritizesCompletedResponseOverOpenedHistory(t *testing.T) {
	var prompt string
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		prompt = stringValue(objectValue(values(input.Get("messages"))[0]).Get("content"))
		jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Short."), "finish_reason", "stop")}))
	})
	other := fields.Copy().Merge(j.New("sessionId", "priority", "command", "create", "now", 1000))
	if _, err := c.h.conversationState("mutation", other); err != nil {
		t.Fatal(err)
	}
	if _, err := c.h.conversationState("mutation", other.Copy().Merge(j.New("command", "append", "requestId", "priority-reply", "role", "assistant", "content", strings.Repeat("Priority reply. ", 30), "now", 2000))); err != nil {
		t.Fatal(err)
	}
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}); err != nil {
		t.Fatal(err)
	}
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "priority", priority: true}); err != nil {
		t.Fatal(err)
	}
	if err := c.tick(3000); err != nil || !strings.Contains(prompt, "Priority reply.") {
		t.Fatal(err, prompt)
	}
	chat, err := c.h.contextDocument(fields)
	if err != nil || objectValue(values(chat.Get("messages"))[1]).Has("compact") {
		t.Fatal("opened history overtook completed response", err, chat)
	}
}

func TestNativeCompactorSerializesInferenceAndCancelsWithoutPublishingFallback(t *testing.T) {
	started, cancelled := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if _, err := body(r); err != nil {
			t.Error(err)
			return
		}
		if calls.Add(1) == 1 {
			close(started)
		}
		<-r.Context().Done()
		close(cancelled)
	})
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- c.tick(1000) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("native model did not start")
	}
	if err := c.tick(1000); err != nil || calls.Load() != 1 {
		t.Fatal("concurrent tick admitted another model", err, calls.Load())
	}
	c.stop()
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("shutdown did not cancel model request")
	}
	if err := <-done; err == nil {
		t.Fatal("cancelled compaction claimed completion")
	}
	chat, err := c.h.contextDocument(fields)
	if err != nil || objectValue(values(chat.Get("messages"))[1]).Has("compact") {
		t.Fatal("shutdown published fallback", err, chat)
	}
}

func TestNativeCompactorDropsDeletedSourceWithoutResurrection(t *testing.T) {
	var c *chatCompactor
	var fields *j.Object
	c, fields = compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if _, err := c.h.conversationState("mutation", fields.Copy().Merge(j.New("command", "delete", "now", 3000))); err != nil {
			t.Error(err)
		}
		jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Late gist."), "finish_reason", "stop")}))
	})
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}); err != nil {
		t.Fatal(err)
	}
	if err := c.tick(1000); err != nil {
		t.Fatal(err)
	}
	if chat, err := c.h.contextDocument(fields); err != nil || chat != nil {
		t.Fatal("compaction restored a deleted conversation", err, chat)
	}
}

func TestNativeCompactorActivationFollowsWholeRunCompletion(t *testing.T) {
	for _, status := range []string{"done", "error", "cancelled"} {
		t.Run(status, func(t *testing.T) {
			c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("activation must not wait for inference") })
			c.h.compactionMu.Lock()
			c.h.compactor = c
			c.h.compactionMu.Unlock()
			call := func(command string, extra ...any) *j.Object {
				t.Helper()
				reply := c.h.liveRuns.Call(context.Background(), j.New("command", command, "id", "run", "userId", "user-1", "sessionId", "chat", "directory", fields.Get("directory"), "now", 3000).Merge(j.New(extra...)))
				if reply.Has("error") {
					t.Fatal(string(j.Encode(reply)))
				}
				return objectValue(reply.Get("run"))
			}
			call("create")
			call("text", "text", strings.Repeat("Intermediate text. ", 30))
			call("split")
			if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}); err != nil {
				t.Fatal(err)
			}
			if len(c.pending) != 0 {
				t.Fatal("opening an active run activated compaction")
			}
			call("text", "text", strings.Repeat("Completed new reply. ", 30))
			finished := call("finish", "status", status)
			want := 0
			if status == "done" {
				want = 1
			}
			if len(c.pending) != want {
				t.Fatal(status, c.pending)
			}
			if want != 0 && c.pending[0].through != contextNumber(finished.Get("assistantMessageId")) {
				t.Fatal("completion boundary changed", c.pending, string(j.Encode(finished)))
			}
		})
	}
}

func TestNativeCompactorSkipsShortAndStreamingRows(t *testing.T) {
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("short source invoked model") })
	chat, err := c.h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	chat.Set("messages", []any{j.New("id", 1, "session_id", "chat", "created_at", 1000, "role", "user", "state", "final", "content", conversations.NormalizeContent("Hello!")), j.New("id", 2, "session_id", "chat", "created_at", 2000, "role", "assistant", "state", "streaming", "content", conversations.NormalizeContent("unfinished"))})
	if reply := c.h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}); err != nil {
		t.Fatal(err)
	}
	if err := c.tick(1000); err != nil {
		t.Fatal(err)
	}
	chat, err = c.h.contextDocument(fields)
	if err != nil || objectValue(values(chat.Get("messages"))[0]).Has("compact") || objectValue(values(chat.Get("messages"))[1]).Has("compact") {
		t.Fatal(chat, err)
	}
}
