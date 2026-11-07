package domains

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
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

// Run the actual predecessor scenarios through the production native effect,
// canonical conversation writer, media owner and retained publication receipt.
func TestNativeDeliveryMatchesActualTypeScriptPredecessor(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	captures := values(deliveryPredecessor(t).Get("cases"))
	if len(captures) != 8 {
		t.Fatal("Missing delivery predecessor scenarios")
	}
	for _, value := range captures {
		capture := objectValue(value)
		input, expected := objectValue(capture.Get("input")), objectValue(capture.Get("expected"))
		t.Run(stringValue(input.Get("name")), func(t *testing.T) {
			active, observations := j.New(), j.New()
			h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, value any) (any, error) {
				if action != "domainObservations" || user != "user-1" {
					return nil, errors.New("Native delivery invoked a legacy provider")
				}
				q := objectValue(value)
				if pending := objectValue(q.Get("pending")); pending != nil {
					active.Set(stringValue(pending.Get("callId")), j.Clone(pending))
				}
				for _, key := range []string{"conversation", "media", "source", "sessionSummaries"} {
					if q.Has(key) {
						observations.Set(key, q.Get(key))
					}
				}
				return observations.Copy().Merge(j.New("active", active.Values())), nil
			})
			t.Cleanup(h.Close)
			ctx := context.Background()
			directory := filepath.Join(h.root, "users", "user-1", "chats")
			fields := j.New("directory", directory, "sessionId", "chat", "userId", "user-1", "now", 1000)
			if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create", "name", "Delivery"))); err != nil {
				t.Fatal(err)
			}
			owner := objectValue(objectValue(input.Get("job")).Get("owner")).Copy()
			var messageID any
			if row := objectValue(input.Get("row")); row != nil {
				message, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "assistant", "content", row.Get("content"), "requestId", "original")))
				if err != nil {
					t.Fatal(err)
				}
				messageID = objectValue(objectValue(message).Get("value")).Get("id")
				if !truthy(messageID) {
					t.Fatal("Fixture did not allocate an owned message")
				}
				if truthy(owner.Get("messageId")) {
					owner.Set("messageId", messageID)
				}
			}
			owner.Set("workspace", h.root)
			value, err := h.jobCall("user-1", "create", j.New("name", "fixture", "callId", "call", "args", j.New(), "owner", owner, "resources", []any{}, "dependencies", []any{}))
			if err != nil {
				t.Fatal(err)
			}
			id := objectValue(value).Get("id")
			if _, err := h.jobCall("user-1", "finish", id, objectValue(input.Get("job")).Get("status"), input.Get("result")); err != nil {
				t.Fatal(err)
			}
			value, err = h.jobCall("user-1", "getMetadata", id)
			if err != nil {
				t.Fatal(err)
			}
			job := objectValue(value)
			if saved := objectValue(input.Get("saved")); saved != nil {
				row, err := conversations.Read(directory, "chat")
				if err != nil {
					t.Fatal(err)
				}
				chat := objectValue(row.Get("chat"))
				chat.Ensure("state").Set("runs", j.New("origin", j.New("id", "origin", "kind", "chat", "title", "Origin", "refId", "chat", "status", saved.Get("status"), "summary", nil, "error", nil, "createdAt", 1000, "updatedAt", 2000, "sequenceId", 1000)))
				if _, err := conversations.Write(directory, chat, false, "", stringValue(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
			}
			if input.Get("live") != nil {
				created := h.privateCall(j.New("domain", "live-runs", "user", "user-1", "request", j.New("command", "create", "id", "origin", "sessionId", "chat", "directory", directory)))
				if created.Get("error") != nil {
					t.Fatal(string(j.Encode(created)))
				}
			}
			if len(values(expected.Get("assetReads"))) > 0 {
				for _, value := range values(input.Get("assets")) {
					asset := objectValue(value)
					options := media.Record{}
					for _, key := range []string{"id", "filename", "mimeType", "width", "height", "source"} {
						options[key] = asset.Get(key)
					}
					if _, err := h.media.Publish(filepath.Join(h.root, "users", "user-1", "assets"), strings.NewReader(stringValue(asset.Get("bytes"))), options, 1700000000000); err != nil {
						t.Fatal(err)
					}
				}
			}
			// A physically unavailable body proves these paths do not load it.
			if expected.Get("resultReads") == float64(0) {
				row, err := conversations.Read(directory, "chat")
				if err != nil {
					t.Fatal(err)
				}
				chat := objectValue(row.Get("chat"))
				locations := []any{chat.Get("actions")}
				for _, value := range values(chat.Get("messages")) {
					locations = append(locations, objectValue(value).Get("actions"))
				}
				for _, location := range locations {
					objectValue(objectValue(objectValue(location).Get(stringValue(id))).Get("payloads")).Del("result.json")
				}
				if _, err := conversations.Write(directory, chat, false, "", stringValue(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
				if _, err := h.jobCall("user-1", "getResult", id); err == nil {
					t.Fatal("Fixture did not make the accepted result unavailable")
				}
			}
			x := &executionRuntime{handler: h}
			delivered, err := x.effects().Deliver(ctx, job)
			wantDelivered := expected.Get("delivered")
			if input.Get("name") == "unbound-message" {
				// The predecessor claimed delivery without a recipient. Keep
				// the result for its caller instead of retiring unseen work.
				wantDelivered = false
				retained, readErr := h.jobCall("user-1", "getMetadata", id)
				if readErr != nil || retained == nil || objectValue(retained).Get("deliveredAt") != nil {
					t.Fatal("Unbound output was retired before caller handoff", retained, readErr)
				}
			}
			if expected.Get("error") != nil {
				if err == nil || err.Error() != expected.Get("error") || delivered {
					t.Fatalf("Native error %v; predecessor %s", err, expected.Get("error"))
				}
			} else if err != nil || delivered != wantDelivered {
				t.Fatalf("Native delivered %v %v; predecessor %s", delivered, err, j.Encode(expected))
			}
			row, err := conversations.Read(directory, "chat")
			if err != nil {
				t.Fatal(err)
			}
			added := []any{}
			for _, value := range values(objectValue(row.Get("chat")).Get("messages")) {
				message := objectValue(value)
				if message.Get("id") == messageID {
					parts := values(objectValue(message.Get("content")).Get("parts"))
					before := len(values(conversations.NormalizeContent(objectValue(input.Get("row")).Get("content")).Get("parts")))
					added = parts[before:]
				}
			}
			if !j.DeepEqual(added, expected.Get("addedParts")) {
				t.Fatalf("Native parts %s; predecessor %s", j.Encode(added), j.Encode(expected.Get("addedParts")))
			}
			completed := objectValue(active.Get(h.deliveryID(job)))
			events := append(values(expected.Get("activity")), values(expected.Get("transient"))...)
			if len(events) == 0 {
				if completed.Get("envelope") != nil {
					t.Fatal("Delivery emitted a notification absent from the predecessor")
				}
			} else {
				event := objectValue(events[0]).Copy()
				if event.Has("messageId") {
					event.Set("messageId", messageID)
				}
				if !j.DeepEqual(objectValue(objectValue(completed.Get("envelope")).Get("event")).Without("ts"), event) {
					t.Fatalf("Native notification %s; predecessor %s", j.Encode(completed.Get("envelope")), j.Encode(event))
				}
			}
			if expected.Get("error") == nil {
				if again, err := x.effects().Deliver(ctx, job); err != nil || again != delivered || !j.DeepEqual(completed.Get("envelope"), objectValue(active.Get(h.deliveryID(job))).Get("envelope")) {
					t.Fatal("Retry changed the accepted publication", err)
				}
			}
			failures, err := h.jobCall("user-1", "failures", "chat")
			if err != nil || len(values(failures)) != len(values(expected.Get("resumes"))) {
				t.Fatal("Delivery lost or duplicated an orphaned resume", string(j.Encode(failures)), err)
			}
			for _, value := range values(failures) {
				if objectValue(value).Get("jobId") != id || objectValue(value).Get("kind") != "resume" {
					t.Fatal("Continuation lost its original accepted action")
				}
			}
		})
	}
}
