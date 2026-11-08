package domains

import (
	"context"
	"net/http"
	"testing"

	chatcontext "github.com/aristath/go-chat-context"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeCompactorReplacementPublishesReturnedRecordWithoutAnotherModel(t *testing.T) {
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("replacement repeated a completed model request")
		jsonResponse(w, 500, j.New("error", "must not execute"))
	})
	chat, err := c.h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	loaded := c.h.setting("user-1", "load", nil)
	recipe := settings.ResolveChatCompaction(objectValue(loaded.Get("result")).Get("chatCompaction"))
	record := chatcontext.FinishCompaction(objectValue(values(chat.Get("messages"))[1]), recipe, 1000, []any{j.New("output", "Already returned gist.", "finish_reason", "stop")}, nil)
	c.h.compactionMu.Lock()
	c.h.compactor = c
	c.h.compactionMu.Unlock()
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat", through: 2, record: record}); err != nil {
		t.Fatal(err)
	}
	checkpoint := j.New("chatCompaction", c.h.compactionCheckpoint(), "conversation", c.h.conversations.Checkpoint(), "observation", c.h.settings.Checkpoint())
	c.h.Close()
	replacement := New(c.h.root, c.h.appRoot, "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" && args == nil {
			return checkpoint, nil
		}
		if action == "contextProvider" {
			return []any{}, nil
		}
		return nil, nil
	})
	defer replacement.Close()
	if err := replacement.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if replacement.compactor == nil {
		t.Fatal("replacement lost enabled compaction queue")
	}
	if err := replacement.compactor.tick(1000); err != nil {
		t.Fatal(err)
	}
	saved, err := replacement.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	if compact := objectValue(objectValue(values(saved.Get("messages"))[1]).Get("compact")); !j.DeepEqual(compact, record) {
		t.Fatal(string(j.Encode(saved)))
	}
}

func TestNativeCompactorStartupRemainsDormantWithoutSelectedChats(t *testing.T) {
	c, _ := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("native startup backfilled an unopened chat")
		jsonResponse(w, 500, j.New("error", "must not execute"))
	})
	c.h.startCompactor(nil)
	defer c.h.stopCompactor()
	if err := c.h.compactor.tick(1000); err != nil {
		t.Fatal(err)
	}
	state := c.h.compactionCheckpoint()
	if state.Get("enabled") != true || len(values(state.Get("entries"))) != 0 {
		t.Fatal(string(j.Encode(state)))
	}
	c.h.stopCompactor()
	if c.h.compactionCheckpoint().Get("enabled") != false {
		t.Fatal("stopped compactor retained admission")
	}
}
