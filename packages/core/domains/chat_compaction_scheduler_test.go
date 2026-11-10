package domains

import (
	"context"
	"net/http"
	"strings"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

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

func TestNativeResponsesDoNotStartAutomaticCompaction(t *testing.T) {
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
			call("finish", "status", status)
			if len(c.pending) != 0 {
				t.Fatal("ordinary responses must not schedule summary inference", status, c.pending)
			}
		})
	}
}
