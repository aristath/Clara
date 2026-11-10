package domains

import (
	"context"
	"errors"
	"path/filepath"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeDeliveryRetainsPublicationUntilCanonicalAcknowledgement(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	active, observations := j.New(), j.New()
	loseSaved, lost := true, false
	effect := func(_ context.Context, action, user string, value any) (any, error) {
		if action != "domainObservations" {
			return nil, errors.New("Native delivery invoked a legacy provider")
		}
		q := objectValue(value)
		if pending := objectValue(q.Get("pending")); pending != nil {
			if loseSaved && pending.Get("domain") == "tool-delivery" && pending.Get("saved") != nil && pending.Get("completed") == nil {
				loseSaved, lost = false, true
				return nil, errors.New("lost saved-publication observation")
			}
			active.Set(stringValue(pending.Get("callId")), j.Clone(pending))
		}
		if id := stringValue(q.Get("settled")); id != "" {
			active.Del(id)
		}
		for _, key := range []string{"conversation", "media", "source", "sessionSummaries"} {
			if q.Has(key) {
				observations.Set(key, q.Get(key))
			}
		}
		return observations.Copy().Merge(j.New("active", active.Values())), nil
	}
	h := New(root, app, "user-1", effect)
	fields := j.New("directory", filepath.Join(root, "users", "user-1", "chats"), "sessionId", "chat", "userId", "user-1", "now", 1000)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create", "name", "Delivery"))); err != nil {
		t.Fatal(err)
	}
	value, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "assistant", "content", "Original reply", "requestId", "reply")))
	if err != nil {
		t.Fatal(err)
	}
	messageID := objectValue(objectValue(value).Get("value")).Get("id")
	if !truthy(messageID) {
		t.Fatal("Fixture did not allocate an owned message")
	}
	value, err = h.jobCall("user-1", "create", j.New("name", "fixture", "callId", "accepted", "args", j.New(), "owner", j.New("userId", "user-1", "sessionId", "chat", "messageId", messageID, "runId", "origin", "workspace", root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	id := objectValue(value).Get("id")
	if _, err := h.jobCall("user-1", "finish", id, "succeeded", j.New("ok", true, "text", "Accepted output α😀")); err != nil {
		t.Fatal(err)
	}
	value, err = h.jobCall("user-1", "getMetadata", id)
	if err != nil {
		t.Fatal(err)
	}
	job := objectValue(value)
	x := &executionRuntime{handler: h}
	if delivered, err := x.deliverToolJob(context.Background(), job); delivered || err == nil || !lost {
		t.Fatal("Lost publication was acknowledged")
	}
	receiptID := h.deliveryID(job)
	if objectValue(active.Get(receiptID)).Get("fields") == nil || objectValue(active.Get(receiptID)).Get("saved") != nil {
		t.Fatal("Fixture did not preserve the earlier prepared receipt")
	}
	h.Close()
	// Fresh Handler replay uses the retained preparation, without replacing the
	// canonical message or starting another provider. Separate assembled-app
	// process-loss fixtures must also qualify this boundary before release.
	h = New(root, app, "user-1", effect)
	t.Cleanup(h.Close)
	if err := h.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	x = &executionRuntime{handler: h}
	if delivered, err := x.deliverToolJob(context.Background(), job); !delivered || err != nil {
		t.Fatalf("Publication did not recover: %v", err)
	}
	completed := objectValue(active.Get(receiptID))
	if completed.Get("completed") != true || completed.Get("envelope") == nil || completed.Has("fields") {
		t.Fatal("Accepted delivery was not retained compactly until ACK")
	}
	if delivered, err := x.deliverToolJob(context.Background(), job); !delivered || err != nil {
		t.Fatal("Accepted replay failed", err)
	}
	if !j.DeepEqual(completed.Get("envelope"), objectValue(active.Get(receiptID)).Get("envelope")) {
		t.Fatal("Same-epoch publication was emitted twice")
	}
	read := h.conversations.Call(j.New("op", "read", "directory", fields.Get("directory"), "id", "chat"), nil)
	chat := objectValue(objectValue(read.Get("value")).Get("chat"))
	results := 0
	for _, value := range values(chat.Get("messages")) {
		for _, part := range values(objectValue(objectValue(value).Get("content")).Get("parts")) {
			if objectValue(part).Get("type") == "tool_result" {
				results++
			}
		}
	}
	if results != 1 {
		t.Fatalf("Publication replay produced %d result parts", results)
	}
	event := objectValue(objectValue(completed.Get("envelope")).Get("event"))
	if !j.DeepEqual(event.Without("ts"), j.New("type", "chat.message.updated", "userId", "user-1", "sessionId", "chat", "messageId", messageID, "runId", "origin")) {
		t.Fatalf("Delivery lost its original publication scope: %s", j.Encode(event))
	}
	failures, err := h.jobCall("user-1", "failures", "chat")
	if err != nil || len(values(failures)) != 0 {
		t.Fatal("Delivery fabricated a continuation for an absent origin", err)
	}
	if _, err := h.jobCall("user-1", "markDelivered", id); err != nil {
		t.Fatal(err)
	}
	if !active.Has(receiptID) {
		t.Fatal("Receipt retired before the canonical acknowledgement")
	}
	if err := h.acknowledgeToolDelivery(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	if active.Has(receiptID) {
		t.Fatal("Acknowledged delivery receipt was not retired")
	}
}
