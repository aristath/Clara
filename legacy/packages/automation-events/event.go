// Package events owns the common automation event and delivery contract.
// Storage layouts, transaction replay and damaged-record recovery stay with owners.
package events

import (
	"errors"

	j "github.com/aristath/go-storage/jsonvalue"
	"math"
)

func Normalize(input *j.Object, bounded func(any, int, string) (string, error)) (*j.Object, error) {
	if input == nil {
		return nil, errors.New("automation_event_invalid")
	}
	id, err := bounded(input.Get("id"), 200, "automation_event_id_invalid")
	if err != nil {
		return nil, err
	}
	kind := input.Get("kind")
	if kind != "time" && kind != "calendar" && kind != "todo" && kind != "clara" {
		return nil, errors.New("automation_event_kind_invalid")
	}
	at := j.Number(input.Get("occurredAt"))
	if !j.SafeInteger(at) || at.(float64) < 0 {
		return nil, errors.New("automation_event_time_invalid")
	}
	payload, ok := input.Get("payload").(*j.Object)
	if !ok || payload == nil {
		return nil, errors.New("automation_event_payload_invalid")
	}
	out := j.New("id", id, "kind", kind, "occurredAt", at, "payload", j.Clone(payload))
	if input.Has("targetRuleId") {
		id, err := bounded(input.Get("targetRuleId"), 200, "automation_event_target_invalid")
		if err != nil {
			return nil, err
		}
		out.Set("targetRuleId", id)
	}
	if input.Has("lineageRuleIds") && input.Get("lineageRuleIds") != nil {
		values, ok := input.Get("lineageRuleIds").([]any)
		if !ok {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		lineage := []any{}
		seen := map[string]bool{}
		for _, v := range values {
			id, err := bounded(v, 200, "automation_event_lineage_invalid")
			if err != nil {
				return nil, err
			}
			if seen[id] {
				return nil, errors.New("automation_event_lineage_invalid")
			}
			seen[id] = true
			lineage = append(lineage, id)
		}
		if len(lineage) > 8 {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		if len(lineage) > 0 {
			out.Set("lineageRuleIds", lineage)
		}
	}
	return out, nil
}
func Receipt(event *j.Object, createdAt any) (*j.Object, error) {
	createdAt = j.Number(createdAt)
	if !j.SafeInteger(createdAt) || createdAt.(float64) < 0 {
		return nil, errors.New("automation_event_created_at_invalid")
	}
	return j.New("event", event, "createdAt", createdAt, "deliveredAt", nil, "attempts", 0, "nextAttemptAt", createdAt, "lastError", nil), nil
}
func Failure(at, attempts float64) (float64, float64) {
	attempts = math.Min(attempts+1, 1000000)
	return attempts, at + math.Min(3600000, 1000*math.Pow(2, math.Min(attempts-1, 12)))
}
