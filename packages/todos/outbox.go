package todos

import (
	"errors"
	"math"
	"reflect"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func newEvent(input Object, createdAt any) (Object, error) {
	if input == nil {
		return nil, errors.New("automation_event_invalid")
	}
	id, err := boundedText(input["id"], 200, "automation_event_id_invalid")
	if err != nil {
		return nil, err
	}
	if !contains([]any{"time", "calendar", "todo", "clara"}, input["kind"]) {
		return nil, errors.New("automation_event_kind_invalid")
	}
	if !integer(input["occurredAt"]) || number(input["occurredAt"]) < 0 {
		return nil, errors.New("automation_event_time_invalid")
	}
	if object(input["payload"]) == nil {
		return nil, errors.New("automation_event_payload_invalid")
	}
	event := Object{"id": id, "kind": input["kind"], "occurredAt": input["occurredAt"], "payload": clone(input["payload"])}
	if v, exists := input["targetRuleId"]; exists {
		target, err := boundedText(v, 200, "automation_event_target_invalid")
		if err != nil {
			return nil, err
		}
		event["targetRuleId"] = target
	}
	if v, exists := input["lineageRuleIds"]; exists && v != nil {
		lineage, ok := v.([]any)
		if !ok {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		out := []any{}
		for _, v := range lineage {
			id, err := boundedText(v, 200, "automation_event_lineage_invalid")
			if err != nil {
				return nil, err
			}
			if contains(out, id) {
				return nil, errors.New("automation_event_lineage_invalid")
			}
			out = append(out, id)
		}
		if len(out) > 8 {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		if len(out) > 0 {
			event["lineageRuleIds"] = out
		}
	}
	if len([]byte(jsonText(event))) > 256*1024 {
		return nil, errors.New("automation_event_too_large")
	}
	if !integer(createdAt) || number(createdAt) < 0 {
		return nil, errors.New("automation_event_created_at_invalid")
	}
	return Object{"revision": float64(0), "event": event, "createdAt": createdAt, "attempts": float64(0), "nextAttemptAt": createdAt, "lastError": nil, "deliveredAt": nil}, nil
}
func (s *store) outbox(op string, q Object) (any, error) {
	at, exists := q["at"]
	if !exists {
		at = s.files.now()
	}
	switch op {
	case "enqueue":
		created, exists := q["createdAt"]
		if !exists {
			created = s.files.now()
		}
		entry, err := newEvent(object(q["event"]), created)
		if err != nil {
			return nil, err
		}
		path := outboxPath(text(object(q["event"])["id"]))
		if err = s.files.prepare(); err != nil {
			return nil, err
		}
		exists, err = s.files.has(path)
		if err != nil {
			return nil, err
		}
		if exists {
			old, err := s.files.read(path, validateOutbox)
			if err != nil {
				return nil, err
			}
			if !reflect.DeepEqual(old["event"], entry["event"]) {
				return nil, errors.New("automation_event_id_conflict")
			}
			return false, nil
		}
		err = s.files.commit([]any{}, []any{}, []any{entry})
		return err == nil, err
	case "has":
		if err := s.files.prepare(); err != nil {
			return nil, err
		}
		return s.files.has(outboxPath(text(q["id"])))
	case "pending", "nextAttemptAt", "prune":
		limit := float64(100)
		if v, ok := q["limit"]; ok {
			limit = number(v)
			if !integer(v) {
				return nil, errors.New("automation_event_limit_invalid")
			}
		}
		if op == "pending" && (limit < 1 || limit > 500) {
			return nil, errors.New("automation_event_limit_invalid")
		}
		result := []any{}
		var next any
		count := float64(0)
		collator := collate.New(language.English)
		err := s.files.outboxRecords(func(r Object) error {
			switch op {
			case "pending":
				if r["deliveredAt"] == nil && number(r["nextAttemptAt"]) <= number(at) {
					result = insertBounded(result, r, int(limit), func(a, b Object) int {
						if a["createdAt"] != b["createdAt"] {
							if number(a["createdAt"]) < number(b["createdAt"]) {
								return -1
							}
							return 1
						}
						return collator.CompareString(text(object(a["event"])["id"]), text(object(b["event"])["id"]))
					})
				}
			case "nextAttemptAt":
				if r["deliveredAt"] == nil && (next == nil || number(r["nextAttemptAt"]) < number(next)) {
					next = r["nextAttemptAt"]
				}
			case "prune":
				if r["deliveredAt"] != nil && number(r["deliveredAt"]) < number(at) {
					if err := s.files.remove(outboxPath(text(object(r["event"])["id"]))); err != nil {
						return err
					}
					count++
				}
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		if op == "nextAttemptAt" {
			return next, nil
		}
		if op == "prune" {
			return count, nil
		}
		return result, nil
	case "delivered", "failed":
		if err := s.files.prepare(); err != nil {
			return nil, err
		}
		path := outboxPath(text(q["id"]))
		if op == "delivered" {
			exists, err := s.files.has(path)
			if err != nil {
				return nil, err
			}
			if !exists {
				return false, nil
			}
		}
		r, err := s.files.read(path, validateOutbox)
		if err != nil {
			return nil, err
		}
		if op == "delivered" {
			if r["deliveredAt"] != nil {
				return false, nil
			}
			r["revision"] = number(r["revision"]) + 1
			r["deliveredAt"] = at
			r["lastError"] = nil
			_, err = s.files.write(path, r, validateOutbox)
			return true, err
		}
		if r["deliveredAt"] != nil {
			return nil, errors.New("automation_event_not_pending")
		}
		attempts := min(number(r["attempts"])+1, 1000000)
		next := number(at) + min(float64(3600000), 1000*math.Pow(2, min(attempts-1, 12)))
		r["revision"] = number(r["revision"]) + 1
		r["attempts"] = attempts
		r["nextAttemptAt"] = next
		message := trim(text(q["error"]))
		if message == "" {
			message = "Unknown dispatch failure"
		}
		r["lastError"] = truncateUTF16(message, 1000)
		_, err = s.files.write(path, r, validateOutbox)
		return next, err
	}
	return nil, errors.New("Unknown todo outbox operation")
}
