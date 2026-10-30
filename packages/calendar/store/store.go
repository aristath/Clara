package store

import (
	"context"
	"errors"
	"maps"
	"reflect"
	"regexp"
	"strings"

	calendar "github.com/aristath/go-calendar"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

var calendarExecute = calendar.Evaluate

type store struct {
	files      *fileStore
	configPath string
	suspend    func() func()
}

func (s *store) calendar(q Object) (Object, error) {
	config, err := calendar.LoadConfig(s.configPath)
	if err != nil {
		return nil, err
	}
	input, err := jsonBytes(q, false)
	if err != nil {
		return nil, err
	}
	if int64(len(input)) > config.MaxRequestBytes {
		return nil, errors.New("Calendar request exceeds configured byte safeguard")
	}
	if s.suspend != nil {
		resume := s.suspend()
		defer resume()
	}
	var request calendar.Request
	if err := calendar.DecodeInput(input, &request); err != nil {
		return nil, err
	}
	result, err := calendarExecute(context.Background(), request, config)
	if err != nil {
		return nil, err
	}
	output, err := jsonBytes(result, false)
	if err != nil {
		return nil, err
	}
	if int64(len(output)) > config.MaxResponseBytes {
		return nil, errors.New("Calendar response exceeds configured byte safeguard")
	}
	var r Object
	err = decode(output, &r)
	return r, err
}
func (s *store) fields(input Object) (Object, error) {
	event := Object{"id": float64(0)}
	for _, k := range []string{"title", "at", "inclusionRules", "additionalDates", "excludedDates", "exclusionRules", "exceptions"} {
		if v, ok := input[k]; ok {
			event[k] = v
		}
	}
	for k, fallback := range (Object{"description": "", "allDay": false, "duration": "", "recurrence": nil, "metadata": Object{}}) {
		v := input[k]
		if v == nil {
			v = fallback
		}
		event[k] = v
	}
	result, err := s.calendar(Object{"operation": "normalizeEvent", "event": event})
	if err != nil {
		return nil, err
	}
	delete(result, "id")
	return result, nil
}

// Callers already own the record: reads isolate cache/pending state, and
// mutations commit a separate copy before returning their normalized record.
func publicItem(r Object) Object {
	r = maps.Clone(r)
	delete(r, "revision")
	delete(r, "createdAt")
	delete(r, "updatedAt")
	return r
}
func (s *store) event(item Object, kind string, now float64, context Object) (Object, error) {
	payload := Object{"event": kind, "eventId": item["id"], "calendarId": "clara", "source": "core", "location": nil}
	for _, k := range []string{"title", "description", "allDay", "at", "duration"} {
		payload[k] = item[k]
	}
	if location := object(item["metadata"])["location"]; isString(location) {
		payload["location"] = location
	}
	event := Object{"id": "calendar:" + uuid(), "kind": "calendar", "occurredAt": now, "payload": payload}
	if lineage := array(context["automationLineage"]); len(lineage) > 0 {
		event["lineageRuleIds"] = lineage
	}
	return newEvent(event, now)
}
func (s *store) create(input, context Object) (Object, error) {
	normalized, err := s.fields(input)
	if err != nil {
		return nil, err
	}
	now := s.files.now()
	id, err := s.files.allocate()
	if err != nil {
		return nil, err
	}
	item := normalized
	item["id"] = id
	item["createdAt"] = now
	item["updatedAt"] = now
	item["revision"] = float64(0)
	event, err := s.event(item, "created", now, context)
	if err != nil {
		return nil, err
	}
	if err = s.files.commit([]any{item}, []any{}, []any{event}); err != nil {
		return nil, err
	}
	return publicItem(item), nil
}
func (s *store) update(id any, patch, context Object) (Object, error) {
	for {
		if err := s.files.prepare(); err != nil {
			return nil, err
		}
		current, err := s.files.get(id)
		if err != nil || current == nil {
			return nil, err
		}
		if expected, ok := context["expectedRevision"]; ok && !reflect.DeepEqual(current["revision"], expected) {
			return nil, nil
		}
		input := maps.Clone(current)
		for k, v := range patch {
			input[k] = v
		}
		for _, k := range []string{"title", "description"} {
			if v, ok := patch[k]; ok && v == nil {
				input[k] = ""
			}
		}
		normalized, err := s.fields(input)
		if err != nil {
			return nil, err
		}
		if err = s.files.prepare(); err != nil {
			return nil, err
		}
		latest, err := s.files.get(id)
		if err != nil {
			return nil, err
		}
		if latest == nil || !reflect.DeepEqual(latest["revision"], current["revision"]) {
			continue
		}
		now := s.files.now()
		item := normalized
		item["id"] = current["id"]
		item["createdAt"] = current["createdAt"]
		item["revision"] = number(current["revision"]) + 1
		item["updatedAt"] = now
		event, err := s.event(item, "updated", now, context)
		if err != nil {
			return nil, err
		}
		if err = s.files.commit([]any{item}, []any{}, []any{event}); err != nil {
			return nil, err
		}
		return publicItem(item), nil
	}
}
func (s *store) delete(id any, context Object) (bool, error) {
	if err := s.files.prepare(); err != nil {
		return false, err
	}
	current, err := s.files.get(id)
	if err != nil || current == nil {
		return false, err
	}
	if expected, ok := context["expectedRevision"]; ok && !reflect.DeepEqual(current["revision"], expected) {
		return false, nil
	}
	event, err := s.event(current, "deleted", s.files.now(), context)
	if err != nil {
		return false, err
	}
	err = s.files.commit([]any{}, []any{id}, []any{event})
	return err == nil, err
}

var queryTokens = regexp.MustCompile(`[\p{L}\p{N}]+`)

func keywordMatcher(query string) func(Object) bool {
	lower := func(s string) string { return cases.Lower(language.Und).String(s) }
	tokens := queryTokens.FindAllString(lower(query), -1)
	if len(tokens) == 0 {
		return func(Object) bool { return true }
	}
	return func(item Object) bool {
		parts := []string{text(item["title"]), text(item["description"]), text(item["duration"])}
		for _, k := range []string{"exceptions", "inclusionRules", "metadata", "at", "recurrence"} {
			v, ok := item[k]
			if ok {
				parts = append(parts, jsonText(v))
			} else {
				parts = append(parts, "")
			}
		}
		haystack := lower(strings.Join(parts, " "))
		for _, token := range tokens {
			if !strings.Contains(haystack, token) {
				return false
			}
		}
		return true
	}
}
func (s *store) query(options Object) (Object, error) {
	result, err := s.files.snapshot(false)
	if err != nil {
		return nil, err
	}
	matches := keywordMatcher(trim(text(options["query"])))
	items := []any{}
	for _, v := range array(result["items"]) {
		item := object(v)
		if matches(item) {
			items = append(items, publicItem(item))
		}
	}
	result["items"] = items
	return result, nil
}
