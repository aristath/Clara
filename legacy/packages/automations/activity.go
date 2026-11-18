package automations

import (
	"errors"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Consume a native activity envelope in the same transaction as its outbox
// publication. Existing IDs win before replacement sequence/payload metadata.
func (s *store) enqueueActivity(envelope *Object, user string) (any, error) {
	event := obj(envelope.Get("event"))
	if owner, scoped := event.Get("userId").(string); scoped && owner != user {
		return false, nil
	}
	at, err := time.Parse(time.RFC3339Nano, text(envelope.Get("ts")))
	if err != nil || at.UnixMilli() < 0 || !j.SafeInteger(float64(at.UnixMilli())) {
		return nil, errors.New("clara_activity_time_invalid")
	}
	consumer, err := s.activityConsumer(text(envelope.Get("type")))
	if err != nil || !consumer {
		return false, err
	}
	id := envelope.Get("publicationId")
	if id == nil {
		id = text(envelope.Get("ts")) + ":" + j.String(envelope.Get("seq"))
	}
	key := "clara:" + j.String(id)
	exists, err := s.outbox("eventHas", newObject("id", key), float64(at.UnixMilli()))
	if err != nil || exists == true {
		return false, err
	}
	occurredAt := float64(at.UnixMilli())
	payload := event.Copy().Merge(newObject("eventType", envelope.Get("type"), "activitySeq", envelope.Get("seq")))
	return s.enqueue(newObject("id", key, "kind", "clara", "occurredAt", occurredAt, "payload", payload), occurredAt)
}
