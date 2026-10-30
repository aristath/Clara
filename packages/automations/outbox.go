package automations

import (
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"os"
	"sort"
	"strings"
	"unicode/utf16"
)

func units(s string) []uint16 {
	out := []uint16{}
	for len(s) > 0 {
		r, n := j.Rune(s)
		s = s[n:]
		if r > 0xffff {
			a, b := utf16.EncodeRune(r)
			out = append(out, uint16(a), uint16(b))
		} else {
			out = append(out, uint16(r))
		}
	}
	return out
}
func jsLess(a, b string) bool {
	x, y := units(a), units(b)
	for i := 0; i < len(x) && i < len(y); i++ {
		if x[i] != y[i] {
			return x[i] < y[i]
		}
	}
	return len(x) < len(y)
}
func canonical(v any) (string, error) {
	switch x := v.(type) {
	case *Object:
		keys := x.Keys()
		sort.Slice(keys, func(i, k int) bool { return jsLess(keys[i], keys[k]) })
		out := []string{}
		for _, key := range keys {
			s, e := canonical(x.Get(key))
			if e != nil {
				return "", e
			}
			out = append(out, j.Quote(key)+":"+s)
		}
		return "{" + strings.Join(out, ",") + "}", nil
	case []any:
		out := []string{}
		for _, value := range x {
			s, e := canonical(value)
			if e != nil {
				return "", e
			}
			out = append(out, s)
		}
		return "[" + strings.Join(out, ",") + "]", nil
	case float64:
		if math.IsInf(x, 0) || math.IsNaN(x) {
			return "", errors.New("canonicalJsonLoose: non-finite number " + jsText(x))
		}
		return string(j.Encode(x)), nil
	case nil, string, bool:
		return string(j.Encode(x)), nil
	default:
		return "", errors.New("canonicalJsonLoose: unsupported value type")
	}
}
func normalizeEvent(input *Object, evaluation bool) (*Object, error) {
	if input == nil {
		return nil, errors.New("automation_event_invalid")
	}
	id, e := bounded(input.Get("id"), 200, "automation_event_id_invalid", true)
	if e != nil {
		return nil, e
	}
	kind, e := oneOf(input.Get("kind"), []string{"time", "calendar", "todo", "clara"}, "automation_event_kind_invalid")
	if e != nil {
		return nil, e
	}
	if !safe(input.Get("occurredAt")) || num(input.Get("occurredAt")) < 0 {
		return nil, errors.New("automation_event_time_invalid")
	}
	payload, e := plain(input.Get("payload"), "automation_event_payload_invalid")
	if e != nil {
		return nil, e
	}
	if evaluation && len(j.Encode(payload)) > 240*1024 {
		return nil, errors.New("automation_event_payload_too_large")
	}
	out := newObject("id", id, "kind", kind, "occurredAt", input.Get("occurredAt"), "payload", clone(payload))
	if input.Has("targetRuleId") {
		var target string
		if evaluation {
			target, e = ruleID(input.Get("targetRuleId"), "automation_event_lineage_invalid")
		} else {
			target, e = bounded(input.Get("targetRuleId"), 200, "automation_event_target_invalid", true)
		}
		if e != nil {
			return nil, e
		}
		out.Set("targetRuleId", target)
	}
	if evaluation && kind == "time" && !out.Has("targetRuleId") {
		return nil, errors.New("automation_time_target_required")
	}
	if input.Has("lineageRuleIds") {
		source, ok := input.Get("lineageRuleIds").([]any)
		if !ok {
			return nil, errors.New("automation_event_lineage_invalid")
		}
		lineage := []any{}
		seen := map[string]bool{}
		for _, v := range source {
			var id string
			if evaluation {
				id, e = ruleID(v, "automation_event_lineage_invalid")
			} else {
				id, e = bounded(v, 200, "automation_event_lineage_invalid", true)
			}
			if e != nil {
				return nil, e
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
		entry := newObject("event", event, "createdAt", createdAt, "deliveredAt", nil, "attempts", 0, "nextAttemptAt", createdAt, "lastError", nil)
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
		return s.enqueue(obj(q.Get("event")), num(fallback(q.Get("createdAt"), now)))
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
			attempts := math.Min(num(current.Get("attempts"))+1, 1000000)
			at := now + math.Min(3600000, 1000*math.Pow(2, math.Min(attempts-1, 12)))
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
