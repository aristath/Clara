package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) deliveryID(job *j.Object) string {
	return fmt.Sprintf("tool-delivery:%x", sha256.Sum256(j.Encode([]any{h.root, jobUser(job), job.Get("id")})))
}

func backgroundToolRecipient(job *j.Object) bool {
	owner := objectValue(job.Get("owner"))
	if truthy(owner.Get("sessionId")) {
		return truthy(owner.Get("messageId"))
	}
	return strings.HasPrefix(stringValue(owner.Get("runId")), "media-library:")
}

func (x *executionRuntime) acknowledgeCallerDelivery(job *j.Object) error {
	if backgroundToolRecipient(job) {
		return nil
	}
	profile, err := x.profile(jobUser(job))
	if err != nil {
		return err
	}
	return profile.AcknowledgeDelivery(stringValue(job.Get("id")))
}

func (h *Handler) deliveryState(job *j.Object, command string, fields *j.Object) (*j.Object, error) {
	user := jobUser(job)
	if normalized, err := h.userID(user); err != nil || normalized != user {
		return nil, errors.New("Tool result requires its original user")
	}
	q := fields.Copy().Merge(j.New("command", command, "id", job.Get("id"), "userId", user, "owner", job.Get("owner"), "directory", filepath.Join(h.root, "users", user, "chats"), "now", float64(time.Now().UnixMilli())))
	value, err := h.jobCall(user, "toolContext", q)
	if err == nil && command == "delivery-resume" && objectValue(value).Get("needsHistory") == true {
		history, historyErr := h.toolOriginRecord(user, stringValue(objectValue(job.Get("owner")).Get("runId")))
		if historyErr != nil {
			return nil, historyErr
		}
		q.Set("history", nil)
		if history != nil {
			q.Set("history", history)
		}
		value, err = h.jobCall(user, "toolContext", q)
	}
	return objectValue(value), err
}

// Delivery is a native publication, using the same retained write receipt as
// other Core mutations. Accepted output is not dispatched through Node again.
func (x *executionRuntime) deliverToolJob(ctx context.Context, job *j.Object) (bool, error) {
	h, user := x.handler, jobUser(job)
	id := h.deliveryID(job)
	observed, err := h.callback(ctx, "domainObservations", user, j.New("lookupCall", id))
	if err != nil {
		return false, err
	}
	var pending *j.Object
	for _, value := range values(objectValue(observed).Get("active")) {
		q := objectValue(value)
		if q.Get("callId") == id {
			if q.Get("domain") != "tool-delivery" || q.Get("user") != user || objectValue(q.Get("job")).Get("id") != job.Get("id") {
				return false, errors.New("Delivery receipt belongs to its original action")
			}
			pending = q
			break
		}
	}
	if pending == nil {
		target, err := h.deliveryState(job, "delivery-target", nil)
		if err != nil {
			return false, err
		}
		if target.Get("pending") == true {
			return false, nil
		}
		if target.Get("removed") == true {
			return true, nil
		}
		owner := objectValue(job.Get("owner"))
		if target.Get("published") == true {
			_, err := h.deliveryState(job, "delivery-resume", nil)
			return err == nil, err
		}
		if target.Get("unbound") != true {
			live, err := h.liveRuns.Snapshot(user, stringValue(owner.Get("runId")))
			if err != nil {
				return false, err
			}
			if live != nil && live.Get("sessionId") != owner.Get("sessionId") {
				live = nil // same scoped lookup semantics as getChatRun(id, session)
			}
			if live.Get("status") == "running" {
				return false, nil
			}
		} else if !backgroundToolRecipient(job) {
			// An unbound result belongs to its caller. In particular, a
			// pre-dispatch cancellation must survive until dispatch observes it.
			return false, nil
		}
		value, err := h.jobCall(user, "getResult", job.Get("id"))
		if err != nil {
			return false, err
		}
		result := objectValue(value)
		pending = j.New("domain", "tool-delivery", "user", user, "callId", id, "job", job)
		if target.Get("unbound") == true {
			assets := []any{}
			for _, value := range values(result.Get("attachments")) {
				ref := objectValue(value)
				if !truthy(ref.Get("speech")) {
					assets = append(assets, ref.Get("assetId"))
				}
			}
			message := "Media created."
			if result.Get("ok") == false {
				message = j.SliceUTF16(stringValue(result.Get("text")), 0, 1000)
			}
			pending.Set("saved", j.New("unbound", true))
			pending.Set("event", j.New("type", "media.creation.completed", "userId", user, "status", job.Get("status"), "message", message, "assetIds", assets))
		} else {
			parts, err := h.toolDeliveryParts(ctx, user, job, result, objectValue(target.Get("content")))
			if err != nil {
				return false, err
			}
			pending.Set("fields", j.New("parts", parts, "hasCall", target.Get("hasCall")))
			pending.Set("event", j.New("type", "chat.message.updated", "userId", user, "sessionId", owner.Get("sessionId"), "messageId", owner.Get("messageId"), "runId", owner.Get("runId")))
		}
	}
	reply := h.privateRequest(WithConsumer(ctx, storage.WriterIdentity(os.Getpid())), pending)
	if reply.Get("error") != nil {
		return false, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
	}
	return reply.Get("result") == true, nil
}

// Each saved phase is retained before advancing. Replaying a prepared write
// merges with current history; replaying a saved write only repairs publication.
func (h *Handler) toolDeliveryWrite(ctx context.Context, input *j.Object) *j.Object {
	q := input.Copy()
	user, id := stringValue(q.Get("user")), stringValue(q.Get("callId"))
	if normalized, err := h.userID(user); err != nil || normalized != user {
		return j.New("error", "Delivery requires its original user")
	}
	job := objectValue(q.Get("job"))
	retry := func(err error) *j.Object { return j.New("error", err.Error(), "next", q, "delay", 250) }
	if jobUser(job) != user || id != h.deliveryID(job) {
		return j.New("error", "Delivery belongs to its original action")
	}
	if q.Get("completed") == true {
		current, err := h.jobCall(user, "getMetadata", job.Get("id"))
		if err != nil {
			return retry(err)
		}
		if current == nil || objectValue(current).Get("deliveredAt") != nil {
			if err := h.acknowledgeToolDelivery(ctx, job); err != nil {
				return retry(err)
			}
			return j.New("result", true)
		}
	}
	retain := func() error {
		return h.rememberPublicWrite(ctx, user, q, j.New("conversation", h.conversations.Checkpoint(), "media", h.mediaCheckpoint()))
	}
	if q.Get("completed") != true {
		if _, err := h.sourceRoot(objectValue(q.Get("source"))); err != nil {
			return retry(err)
		}
	}
	if err := retain(); err != nil {
		return retry(err)
	}
	if q.Get("saved") == nil {
		// Recovered preparations must resolve their owned assets again. A
		// source outage cannot turn an accepted result into dangling output.
		for _, value := range values(objectValue(q.Get("fields")).Get("parts")) {
			part := objectValue(value)
			if !containsString([]string{"image", "audio", "video"}, stringValue(part.Get("type"))) {
				continue
			}
			asset, err := h.mediaRun(ctx, user, "asset", media.Record{"id": part.Get("assetId")})
			if err != nil {
				return retry(err)
			}
			if asset == nil {
				return retry(fmt.Errorf("Saved asset %s is temporarily unavailable", part.Get("assetId")))
			}
		}
		saved, err := h.deliveryState(job, "delivery-publish", objectValue(q.Get("fields")))
		if err != nil {
			return retry(err)
		}
		if saved.Get("pending") == true {
			return retry(errors.New("Tool result publication is waiting for its accepted outcome"))
		}
		q.Set("saved", saved.Without("content"))
		q.Del("fields")
		if err := retain(); err != nil {
			return retry(err)
		}
	}
	saved := objectValue(q.Get("saved"))
	if saved.Get("removed") != true {
		event := objectValue(q.Get("event"))
		if event != nil {
			q.Set("envelope", h.publishRunActivity(h.done, user, id, event, saved.Get("unbound") != true))
			if err := retain(); err != nil {
				return retry(err)
			}
		}
		if saved.Get("unbound") != true {
			if _, err := h.deliveryState(job, "delivery-resume", nil); err != nil {
				return retry(err)
			}
		}
	}
	q.Set("completed", true)
	q.Del("source")
	if err := retain(); err != nil {
		return retry(err)
	}
	return j.New("result", true, "next", q)
}

func (h *Handler) acknowledgeToolDelivery(ctx context.Context, job *j.Object) error {
	user, id := jobUser(job), h.deliveryID(job)
	if err := h.forgetToolInvocation(ctx, user, id); err != nil {
		return err
	}
	h.forgetRunActivity(user, id)
	return nil
}
