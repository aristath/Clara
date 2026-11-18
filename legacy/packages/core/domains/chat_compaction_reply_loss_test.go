package domains

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeCompactorDoesNotRepeatInferenceAfterPublicationReplyLoss(t *testing.T) {
	var calls atomic.Int32
	c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Returned once."), "finish_reason", "stop")}))
	})
	c.h.compactionMu.Lock()
	c.h.compactor = c
	c.h.compactionMu.Unlock()
	var retained *j.Object
	c.h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" {
			return []any{}, nil
		}
		input := objectValue(args)
		if action == "domainObservations" && objectValue(input.Get("pending")).Get("domain") == "conversation-write" && objectValue(objectValue(input.Get("pending")).Get("request")).Get("command") == "compact-record" {
			// The model has returned and its canonical publication frame reached
			// the surviving host, but the old Core loses that acknowledgement.
			retained = j.New("active", []any{j.Clone(input.Get("pending"))}, "chatCompaction", c.h.compactionCheckpoint(), "conversation", c.h.conversations.Checkpoint(), "observation", c.h.settings.Checkpoint())
			return nil, errors.New("publication acknowledgement lost")
		}
		return nil, nil
	}
	if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat"}); err != nil {
		t.Fatal(err)
	}
	if err := c.tick(1000); err == nil || retained == nil || calls.Load() != 1 {
		t.Fatal(err, retained, calls.Load())
	}
	c.h.Close()
	replacement := New(c.h.root, c.h.appRoot, "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" && args == nil {
			return retained, nil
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
	if err := replacement.compactor.tick(301000); err != nil {
		t.Fatal(err)
	}
	chat, err := replacement.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	compact := objectValue(objectValue(values(chat.Get("messages"))[1]).Get("compact"))
	if calls.Load() != 1 || objectValue(values(compact.Get("segments"))[0]).Get("text") != "Returned once." {
		t.Fatal(calls.Load(), string(j.Encode(chat)))
	}
}
