package automations

import (
	"errors"
	"fmt"
	events "github.com/aristath/go-automation-events"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"os"
	"sort"
)

func canonical(v any) (string, error) { return j.Canonical(v) }
func normalizeEvent(input *Object, evaluation bool) (*Object, error) {
	out, err := events.Normalize(input, func(v any, n int, code string) (string, error) { return bounded(v, n, code, true) })
	if err != nil {
		return nil, err
	}
	if evaluation {
		if len(j.Encode(out.Get("payload"))) > 240*1024 {
			return nil, errors.New("automation_event_payload_too_large")
		}
		if out.Has("targetRuleId") {
			id, err := ruleID(out.Get("targetRuleId"), "automation_event_lineage_invalid")
			if err != nil {
				return nil, err
			}
			out.Set("targetRuleId", id)
		}
		if out.Get("kind") == "time" && !out.Has("targetRuleId") {
			return nil, errors.New("automation_time_target_required")
		}
		if out.Has("lineageRuleIds") {
			values := []any{}
			seen := map[string]bool{}
			for _, v := range arr(out.Get("lineageRuleIds")) {
				id, err := ruleID(v, "automation_event_lineage_invalid")
				if err != nil {
					return nil, err
				}
				if seen[id] {
					return nil, errors.New("automation_event_lineage_invalid")
				}
				seen[id] = true
				values = append(values, id)
			}
			out.Set("lineageRuleIds", values)
		}
	}
	return out, nil
}
func (s *store) enqueue(event *Object, createdAt float64) (any, error) {
	event, e := normalizeEvent(event, false)
	if e != nil {
		return nil, e
	}
	encoded, e := canonical(event)
	if e != nil {
		return nil, e
	}
	if len(encoded) > 256*1024 {
		return nil, errors.New("automation_event_too_large")
	}
	if !safe(createdAt) || createdAt < 0 {
		return nil, errors.New("automation_event_created_at_invalid")
	}
	return s.files.atomic(func() (any, error) {
		if e := s.files.assertAvailable(); e != nil {
			return nil, e
		}
		id := text(event.Get("id"))
		existing, e := s.files.read("events", id)
		if e != nil {
			return nil, e
		}
		if existing != nil {
			old, e := canonical(existing.Get("event"))
			if e != nil {
				return nil, e
			}
			if old != encoded {
				return nil, errors.New("automation_event_id_conflict")
			}
			return false, nil
		}
		entry, err := events.Receipt(event, createdAt)
		if err != nil {
			return nil, err
		}
		return true, s.files.put("events", id, entry, []any{"event"})
	})
}
func (s *store) outbox(op string, q *Object, now float64) (any, error) {
	if !safe(now) || now < 0 {
		return nil, errors.New("automation_event_time_invalid")
	}
	id := text(q.Get("id"))
	if op == "eventHas" || op == "eventDelivered" || op == "eventFailed" {
		var e error
		id, e = bounded(q.Get("id"), 200, "automation_event_id_invalid", true)
		if e != nil {
			return nil, e
		}
	}
	switch op {
	case "eventEnqueue":
		created := j.Number(fallback(q.Get("createdAt"), now))
		if !safe(created) || num(created) < 0 {
			return nil, errors.New("automation_event_created_at_invalid")
		}
		return s.enqueue(obj(q.Get("event")), num(created))
	case "eventHas":
		value, e := s.files.read("events", id)
		return value != nil, e
	case "eventPending", "eventNext":
		rows, e := s.files.metadata("events", true)
		if e != nil {
			return nil, e
		}
		blocked := s.files.blockedEvents
		if op == "eventNext" {
			var next any
			for _, row := range rows {
				at := math.Max(num(row.Get("nextAttemptAt")), blocked[text(row.Get("id"))])
				if next == nil || at < num(next) {
					next = at
				}
			}
			return next, nil
		}
		limit, e := requiredInt(fallback(q.Get("limit"), float64(100)), 1, 500, "automation_event_limit_invalid")
		if e != nil {
			return nil, e
		}
		sort.SliceStable(rows, func(i, k int) bool {
			a, b := rows[i], rows[k]
			if num(a.Get("createdAt")) != num(b.Get("createdAt")) {
				return num(a.Get("createdAt")) < num(b.Get("createdAt"))
			}
			return text(a.Get("id")) < text(b.Get("id"))
		})
		out := []any{}
		for _, row := range rows {
			key := text(row.Get("id"))
			if num(row.Get("nextAttemptAt")) > now || blocked[key] > now {
				continue
			}
			value, e := s.files.read("events", key)
			if e != nil {
				blocked[key] = now + 3000
				fmt.Fprintln(os.Stderr, "Automation event payload unavailable; will retry", key, e)
				continue
			}
			delete(blocked, key)
			out = append(out, newObject("event", value.Get("event"), "createdAt", value.Get("createdAt"), "attempts", value.Get("attempts"), "nextAttemptAt", value.Get("nextAttemptAt"), "lastError", value.Get("lastError")))
			if len(out) == int(limit) {
				break
			}
		}
		return out, nil
	case "eventDelivered", "eventFailed":
		return s.files.atomic(func() (any, error) {
			current, e := s.files.read("events", id)
			if e != nil {
				return nil, e
			}
			if current == nil || current.Get("deliveredAt") != nil {
				if op == "eventDelivered" {
					return false, nil
				}
				return nil, errors.New("automation_event_not_pending")
			}
			next := current.Copy()
			if op == "eventDelivered" {
				next.Set("deliveredAt", now)
				next.Set("lastError", nil)
				return true, s.files.put("events", id, next, []any{"event"})
			}
			attempts, at := events.Failure(now, num(current.Get("attempts")))
			message, e := bounded(q.Get("error"), 1000, "automation_event_error_invalid", true)
			if e != nil {
				return nil, e
			}
			next.Set("attempts", attempts)
			next.Set("nextAttemptAt", at)
			next.Set("lastError", message)
			return at, s.files.put("events", id, next, []any{"event"})
		})
	case "eventPrune":
		return s.files.atomic(func() (any, error) {
			rows, e := s.files.metadata("events", false)
			if e != nil {
				return nil, e
			}
			count := 0
			for _, row := range rows {
				if row.Get("deliveredAt") != nil && num(row.Get("deliveredAt")) < now {
					if e = s.files.remove("events", text(row.Get("id"))); e != nil {
						return nil, e
					}
					count++
				}
			}
			return count, nil
		})
	}
	return nil, errors.New("Unknown automation outbox operation")
}
