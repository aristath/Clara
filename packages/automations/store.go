package automations

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"sort"
)

type store struct {
	files  *fileStore
	config string
}

func (s *store) get(kind string, id any) (*Object, error) {
	code := "automation_id_invalid"
	if kind == "runs" {
		code = "automation_run_id_invalid"
	}
	key, e := ruleID(id, code)
	if e != nil {
		return nil, e
	}
	return s.files.read(kind, key)
}
func (s *store) putRule(rule *Object) error {
	return s.files.put("rules", text(rule.Get("id")), rule, []any{"trigger", "action"})
}
func (s *store) putRun(run *Object) error {
	return s.files.put("runs", text(run.Get("id")), run, []any{"triggerPayload", "action", "result"})
}
func (s *store) findRun(ruleID, eventID string) (*Object, error) {
	if e := s.files.load(); e != nil {
		return nil, e
	}
	for _, path := range s.files.stage.Keys() {
		meta := obj(s.files.stage.Get(path))
		if len(path) > 5 && path[:5] == "runs/" && meta != nil && meta.Get("_deleted") != true && meta.Get("ruleId") == ruleID && meta.Get("triggerEventId") == eventID && path == relativeRecord("runs", text(meta.Get("id")))+"/meta.json" {
			return s.get("runs", meta.Get("id"))
		}
	}
	id := s.files.eventRuns[string(j.Encode([]any{ruleID, eventID}))]
	if id == "" {
		return nil, nil
	}
	return s.get("runs", id)
}
func (s *store) createNormalized(input, normalized *Object, now float64) (any, error) {
	var e error
	if normalized == nil {
		normalized, e = normalizedRule(input, nil, now, s.config)
		if e != nil {
			return nil, e
		}
	}

	return s.files.atomic(func() (any, error) {
		if e := s.files.assertAvailable(); e != nil {
			return nil, e
		}
		rawID := input.Get("id")
		if rawID == nil {
			rawID = uuid()
		}
		id, e := ruleID(rawID, "automation_id_invalid")
		if e != nil {
			return nil, e
		}
		current, e := s.get("rules", id)
		if e != nil {
			return nil, e
		}
		if current != nil {
			return nil, errors.New("automation_id_conflict")
		}
		rule := newObject("id", id).Merge(normalized)
		rule.Set("createdAt", now)
		rule.Set("updatedAt", now)
		rule.Set("revision", 1)
		rule.Set("archivedAt", nil)
		rule.Set("lastFiredAt", nil)
		return rule, s.putRule(rule)
	})
}
func (s *store) updateNormalized(id any, patch, normalized *Object, expected any, now float64) (any, error) {
	previous, e := s.get("rules", id)
	if e != nil {
		return nil, e
	}
	if previous == nil {
		return nil, errors.New("automation_not_found")
	}
	if normalized == nil {
		normalized, e = normalizedRule(patch, previous, now, s.config)
		if e != nil {
			return nil, e
		}
	}
	return s.files.atomic(func() (any, error) {
		current, e := s.get("rules", id)
		if e != nil {
			return nil, e
		}
		if current == nil {
			return nil, errors.New("automation_not_found")
		}
		if current.Get("archivedAt") != nil {
			return nil, errors.New("automation_archived")
		}
		rev, e := revision(expected)
		if e != nil {
			return nil, e
		}
		if current.Get("revision") != rev {
			return nil, errors.New("automation_revision_conflict")
		}
		next := current.Copy().Merge(normalized)
		next.Set("updatedAt", now)
		next.Set("revision", num(current.Get("revision"))+1)
		return next, s.putRule(next)
	})
}
func (s *store) archive(id, expected any, now float64, archive bool) (any, error) {
	return s.files.atomic(func() (any, error) {
		current, e := s.get("rules", id)
		if e != nil {
			return nil, e
		}
		if current == nil {
			return nil, errors.New("automation_not_found")
		}
		rev, e := revision(expected)
		if e != nil {
			return nil, e
		}
		if current.Get("revision") != rev {
			return nil, errors.New("automation_revision_conflict")
		}
		if (current.Get("archivedAt") != nil) == archive {
			return current, nil
		}
		next := current.Copy()
		var at any
		if archive {
			at = now
		}
		next.Set("archivedAt", at)
		next.Set("updatedAt", now)
		next.Set("revision", num(current.Get("revision"))+1)
		return next, s.putRule(next)
	})
}
func (s *store) listRules(archived any) ([]*Object, error) {
	rows, e := s.files.metadata("rules", false)
	if e != nil {
		return nil, e
	}
	if e = s.files.completeInventory("rules"); e != nil {
		return nil, e
	}
	out := []*Object{}
	for _, r := range rows {
		if archived == "all" || (archived == true && r.Get("archivedAt") != nil) || (archived != true && r.Get("archivedAt") == nil) {
			out = append(out, r)
		}
	}
	sort.SliceStable(out, func(i, k int) bool {
		a, b := out[i], out[k]
		if num(a.Get("updatedAt")) != num(b.Get("updatedAt")) {
			return num(a.Get("updatedAt")) > num(b.Get("updatedAt"))
		}
		return text(a.Get("id")) < text(b.Get("id"))
	})
	for i, r := range out {
		out[i], e = s.get("rules", r.Get("id"))
		if e != nil {
			return nil, e
		}
	}
	return out, nil
}
func (s *store) begin(ruleID any, eventID any, payload any, now float64) (any, error) {
	return s.files.atomic(func() (any, error) {
		if e := s.files.assertAvailable(); e != nil {
			return nil, e
		}
		rule, e := s.get("rules", ruleID)
		if e != nil {
			return nil, e
		}
		if rule == nil {
			return nil, errors.New("automation_not_found")
		}
		if rule.Get("enabled") != true || rule.Get("archivedAt") != nil {
			return nil, nil
		}
		event, e := bounded(eventID, 200, "automation_trigger_event_id_invalid", false)
		if e != nil {
			return nil, e
		}
		data, e := plain(payload, "automation_trigger_payload_invalid")
		if e != nil {
			return nil, e
		}
		if len(j.Encode(data)) > 256*1024 {
			return nil, errors.New("automation_trigger_payload_too_large")
		}
		existing, e := s.findRun(text(rule.Get("id")), event)
		if e != nil {
			return nil, e
		}
		if existing != nil {
			return newObject("run", existing, "duplicate", true), nil
		}
		cooldown := rule.Get("lastFiredAt") != nil && now-num(rule.Get("lastFiredAt")) < num(rule.Get("cooldownMs"))
		authority := text(rule.Get("authority"))
		status := map[string]string{"observation": "observed", "recommendation": "recommended", "preparation": "prepared", "confirmation": "pending_confirmation", "execution": "pending_execution"}[authority]
		var completed, errorValue any
		if authority == "observation" {
			completed = now
		}
		if cooldown {
			status = "skipped"
			completed = now
			errorValue = "cooldown"
		}
		run := newObject("id", uuid(), "ruleId", rule.Get("id"), "ruleName", rule.Get("name"), "ruleRevision", rule.Get("revision"), "triggerEventId", event, "triggerKind", obj(rule.Get("trigger")).Get("kind"), "triggerPayload", data, "action", rule.Get("action"), "authority", authority, "status", status, "createdAt", now, "completedAt", completed, "result", nil, "error", errorValue)
		if e = s.putRun(run); e != nil {
			return nil, e
		}
		if completed == nil {
			id := string(j.Encode([]any{run.Get("id"), "admission"}))
			if e = s.files.put("effects", id, newObject("id", id, "runId", run.Get("id"), "kind", "admission", "state", "ready", "startedAt", now), nil); e != nil {
				return nil, e
			}
		}
		if !cooldown {
			next := rule.Copy()
			next.Set("lastFiredAt", now)
			if e = s.putRule(next); e != nil {
				return nil, e
			}
		}
		return newObject("run", run, "duplicate", false), nil
	})
}
func resultMatches(current, requested *Object) bool {
	if requested == nil {
		return true
	}
	if current == nil {
		return false
	}
	for _, key := range requested.Keys() {
		if !current.Has(key) || string(j.Encode(current.Get(key))) != string(j.Encode(requested.Get(key))) {
			return false
		}
	}
	return true
}
func (s *store) complete(id, status, result, errorValue any, now float64) (any, error) {
	return s.files.atomic(func() (any, error) {
		key, e := ruleID(id, "automation_run_id_invalid")
		if e != nil {
			return nil, e
		}
		st, e := oneOf(status, []string{"observed", "recommended", "executed", "denied", "skipped", "failed", "cancelled"}, "automation_run_status_invalid")
		if e != nil {
			return nil, e
		}
		var data *Object
		if result != nil {
			data, e = plain(result, "automation_run_result_invalid")
			if e != nil {
				return nil, e
			}
		}
		if errorValue != nil {
			errorValue, e = bounded(errorValue, 1000, "automation_run_error_invalid", false)
			if e != nil {
				return nil, e
			}
		}
		current, e := s.get("runs", key)
		if e != nil {
			return nil, e
		}
		if current == nil {
			return nil, errors.New("automation_run_not_found")
		}
		if current.Get("completedAt") != nil {
			if current.Get("status") == st && resultMatches(obj(current.Get("result")), data) && current.Get("error") == errorValue {
				return current, nil
			}
			return nil, errors.New("automation_run_already_completed")
		}
		next := current.Copy()
		next.Set("status", st)
		next.Set("completedAt", now)
		if data != nil {
			next.Set("result", obj(current.Get("result")).Copy().Merge(data))
		}
		next.Set("error", errorValue)
		if e = s.putRun(next); e != nil {
			return nil, e
		}
		effects, e := s.files.metadata("effects", false)
		if e != nil {
			return nil, e
		}
		for _, effect := range effects {
			if effect.Get("runId") == key {
				if e = s.files.remove("effects", text(effect.Get("id"))); e != nil {
					return nil, e
				}
			}
		}
		return next, nil
	})
}
func (s *store) annotate(id, result any) (any, error) {
	return s.files.atomic(func() (any, error) {
		current, e := s.get("runs", id)
		if e != nil {
			return nil, e
		}
		if current == nil {
			return nil, errors.New("automation_run_not_found")
		}
		if current.Get("completedAt") != nil {
			return nil, errors.New("automation_run_already_completed")
		}
		data, e := plain(result, "automation_run_result_invalid")
		if e != nil {
			return nil, e
		}
		next := current.Copy()
		next.Set("result", obj(current.Get("result")).Copy().Merge(data))
		return next, s.putRun(next)
	})
}
func (s *store) approve(id, actor any, now float64) (any, error) {
	return s.files.atomic(func() (any, error) {
		if !safe(now) || now < 0 {
			return nil, errors.New("automation_timestamp_invalid")
		}
		by, e := bounded(actor, 200, "automation_approved_by_invalid", false)
		if e != nil {
			return nil, e
		}
		current, e := s.get("runs", id)
		if e != nil {
			return nil, e
		}
		if current == nil {
			return nil, errors.New("automation_run_not_found")
		}
		if current.Get("status") != "prepared" && current.Get("status") != "pending_confirmation" {
			return nil, errors.New("automation_run_not_approvable")
		}
		next := current.Copy()
		next.Set("status", "pending_execution")
		next.Set("result", obj(current.Get("result")).Copy().Merge(newObject("approval", newObject("by", by, "at", now))))
		return next, s.putRun(next)
	})
}
func (s *store) runs(ruleID any, limit any, after string, open bool) (any, error) {
	n, e := requiredInt(limit, 1, 500, "automation_run_limit_invalid")
	if e != nil {
		return nil, e
	}
	id := ""
	if !open {
		id, e = ruleIDValue(ruleID)
		if e != nil {
			return nil, e
		}
	}
	rows, e := s.files.metadata("runs", open)
	if e != nil {
		return nil, e
	}
	out := []*Object{}
	for _, row := range rows {
		status := row.Get("status")
		if (open && (status == "prepared" || status == "pending_confirmation" || status == "pending_execution")) || (!open && row.Get("ruleId") == id) {
			out = append(out, row)
		}
	}
	sortRuns(out)
	if after != "" {
		for i, row := range out {
			if row.Get("id") == after {
				out = out[i+1:]
				break
			}
		}
	}
	if len(out) > int(n) {
		out = out[:int(n)]
	}
	for i, row := range out {
		out[i], e = s.get("runs", row.Get("id"))
		if e != nil {
			return nil, e
		}
	}
	return objects(out), nil
}
func ruleIDValue(v any) (string, error) { return ruleID(v, "automation_id_invalid") }
func (s *store) prune(now float64) (any, error) {
	return s.files.atomic(func() (any, error) {
		rows, e := s.files.metadata("runs", false)
		if e != nil {
			return nil, e
		}
		count := 0
		var effectsByRun map[string][]string
		for _, row := range rows {
			if row.Get("completedAt") == nil {
				continue
			}
			rule, e := s.get("rules", row.Get("ruleId"))
			if e != nil {
				return nil, e
			}
			days := float64(30)
			if rule != nil {
				days = num(rule.Get("retentionDays"))
			}
			if num(row.Get("completedAt")) < now-days*86400000 {
				if e = s.files.remove("runs", text(row.Get("id"))); e != nil {
					return nil, e
				}
				if effectsByRun == nil {
					effects, err := s.files.metadata("effects", false)
					if err != nil {
						return nil, err
					}
					effectsByRun = map[string][]string{}
					for _, effect := range effects {
						runID := text(effect.Get("runId"))
						effectsByRun[runID] = append(effectsByRun[runID], text(effect.Get("id")))
					}
				}
				for _, id := range effectsByRun[text(row.Get("id"))] {
					if e = s.files.remove("effects", id); e != nil {
						return nil, e
					}
				}
				count++
			}
		}
		return float64(count), nil
	})
}
