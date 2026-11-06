package todos

import (
	"errors"
	"fmt"
	"maps"
	"reflect"
	"sort"
	"strings"

	"context"
	calendar "github.com/aristath/go-calendar"
)

var calendarExecute = calendar.Evaluate

type store struct {
	files      *fileStore
	configPath string
	suspend    func() func()
}

func requiredID(id any) (float64, error) {
	if !positive(id) {
		return 0, errors.New("id must be a positive integer")
	}
	return number(id), nil
}
func (s *store) get(id any) (Object, error) {
	n, err := requiredID(id)
	if err != nil {
		return nil, err
	}
	return s.files.get(n)
}
func (s *store) calendar(q Object) (Object, error) {
	return calendar.EvaluateObject(context.Background(), q, s.configPath, calendarExecute, s.suspend)
}
func normalizedIDs(v any) ([]any, error) {
	if v == nil {
		return []any{}, nil
	}
	a, ok := v.([]any)
	if !ok {
		return nil, errors.New("dependency_ids must be an array of positive integer ids")
	}
	out := []any{}
	for _, id := range a {
		if !positive(id) {
			return nil, errors.New("dependency_ids must be an array of positive integer ids")
		}
		if !contains(out, id) {
			out = append(out, id)
		}
	}
	return out, nil
}
func (s *store) fields(input Object) (Object, error) {
	ids, err := normalizedIDs(input["dependencyIds"])
	if err != nil {
		return nil, err
	}
	if truthy(input["recurrence"]) && !truthy(input["dueAt"]) {
		return nil, errors.New("recurrence requires due_at")
	}
	var due, rule any
	if truthy(input["dueAt"]) {
		q := Object{"operation": "normalizeDate", "at": input["dueAt"], "requireComplete": true}
		if input["recurrence"] != nil {
			q["rule"] = input["recurrence"]
		}
		schedule, err := s.calendar(q)
		if err != nil {
			return nil, err
		}
		due, rule = schedule["at"], schedule["recurrence"]
	}
	metadata := input["metadata"]
	if metadata == nil {
		metadata = Object{}
	}
	if object(metadata) == nil {
		return nil, errors.New("metadata must be an object")
	}
	if !isString(input["title"]) {
		return nil, errors.New("title must be a string")
	}
	title := trim(text(input["title"]))
	if title == "" {
		return nil, errors.New("title is required")
	}
	priority := input["priority"]
	if priority == nil {
		priority = "normal"
	}
	if !contains([]any{"low", "normal", "high", "urgent"}, priority) {
		return nil, errors.New("priority must be one of low, normal, high, urgent")
	}
	tags := []any{}
	if input["tags"] != nil {
		a, ok := input["tags"].([]any)
		if !ok {
			return nil, errors.New("tags must be an array of strings")
		}
		for _, v := range a {
			if !isString(v) {
				return nil, errors.New("tags must be an array of strings")
			}
			tag := trim(text(v))
			if tag != "" && !contains(tags, tag) {
				tags = append(tags, tag)
			}
		}
	}
	return Object{"title": title, "description": text(input["description"]), "priority": priority, "tags": tags, "dependencyIds": ids, "dueAt": due, "metadata": clone(metadata), "recurrence": rule}, nil
}
func (s *store) validateDependencies(id any, dependencies []any, done bool) error {
	if id != nil && contains(dependencies, id) {
		return errors.New("todo cannot depend on itself")
	}
	incomplete := []string{}
	for _, dependency := range dependencies {
		item, err := s.get(dependency)
		if err != nil {
			return err
		}
		if item == nil {
			return fmt.Errorf("dependency todo %s does not exist", jsonText(dependency))
		}
		if item["done"] != true {
			incomplete = append(incomplete, jsonText(dependency))
		}
	}
	if done && len(incomplete) > 0 {
		return errors.New("todo is blocked by incomplete dependencies: " + strings.Join(incomplete, ", "))
	}
	if id != nil {
		seen := map[float64]bool{}
		stack := append([]any{}, dependencies...)
		for len(stack) > 0 {
			next := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if reflect.DeepEqual(next, id) {
				return errors.New("todo dependencies cannot contain cycles")
			}
			if seen[number(next)] {
				continue
			}
			seen[number(next)] = true
			item, err := s.get(next)
			if err != nil {
				return err
			}
			if item != nil {
				stack = append(stack, array(item["dependencyIds"])...)
			}
		}
	}
	return nil
}
func (s *store) event(item Object, kind string, now float64, context Object) (Object, error) {
	payload := Object{"event": kind, "todoId": item["id"], "archived": item["archivedAt"] != nil, "source": "core"}
	for _, k := range []string{"title", "description", "done", "priority", "tags", "dependencyIds", "dueAt", "recurrenceSeriesId", "recurrenceParentId", "recurrenceIndex"} {
		payload[k] = item[k]
	}
	event := Object{"id": "todo:" + uuid(), "kind": "todo", "occurredAt": now, "payload": payload}
	if lineage := array(context["automationLineage"]); len(lineage) > 0 {
		event["lineageRuleIds"] = lineage
	}
	return newEvent(event, now)
}
func (s *store) commit(writes, deletes, events []any, receipt ...Object) error {
	changed := map[float64]Object{}
	order := []float64{}
	for _, v := range writes {
		r := object(v)
		id := number(r["id"])
		if changed[id] == nil {
			order = append(order, id)
		}
		changed[id] = r
	}
	link := func(dependency, dependent any, add bool) error {
		if contains(deletes, dependency) {
			return nil
		}
		id := number(dependency)
		r := changed[id]
		if r == nil {
			saved, err := s.get(dependency)
			if err != nil {
				return err
			}
			if saved == nil {
				return fmt.Errorf("Dependency %s is unavailable", jsonText(dependency))
			}
			r = saved
			r["revision"] = number(r["revision"]) + 1
			changed[id] = r
			order = append(order, id)
		}
		ids := without(array(r["dependentIds"]), dependent)
		if add {
			ids = append(ids, dependent)
		}
		sort.Slice(ids, func(i, j int) bool { return number(ids[i]) < number(ids[j]) })
		r["dependentIds"] = ids
		return nil
	}
	for _, v := range writes {
		r := object(v)
		saved, err := s.get(r["id"])
		if err != nil {
			return err
		}
		previous := array(saved["dependencyIds"])
		next := array(r["dependencyIds"])
		for _, id := range previous {
			if !contains(next, id) {
				if err := link(id, r["id"], false); err != nil {
					return err
				}
			}
		}
		for _, id := range next {
			if !contains(previous, id) {
				if err := link(id, r["id"], true); err != nil {
					return err
				}
			}
		}
	}
	for _, id := range deletes {
		saved, err := s.get(id)
		if err != nil {
			return err
		}
		for _, dependency := range array(saved["dependencyIds"]) {
			if err := link(dependency, id, false); err != nil {
				return err
			}
		}
	}
	records := []any{}
	for _, id := range order {
		records = append(records, changed[id])
	}
	return s.files.commit(records, deletes, events, receipt...)
}
func (s *store) successor(item Object, now float64, context Object) (Object, []any, error) {
	if item["successorId"] != nil {
		r, err := s.get(item["successorId"])
		if err != nil {
			return nil, nil, err
		}
		if r != nil {
			return nil, []any{}, nil
		}
		item["successorId"] = nil
	}
	if !truthy(item["recurrence"]) || !truthy(item["dueAt"]) {
		return nil, []any{}, nil
	}
	row, err := s.calendar(Object{"operation": "adjacent", "at": item["dueAt"], "rule": item["recurrence"], "direction": "next"})
	if err != nil {
		return nil, nil, err
	}
	rule := copyObject(object(item["recurrence"]))
	if count, exists := rule["count"]; exists {
		if number(count) <= 1 {
			return nil, []any{}, nil
		}
		rule["count"] = number(count) - 1
	}
	if row == nil || row["at"] == nil {
		return nil, []any{}, nil
	}
	high := number(item["sortOrder"])
	ids, err := s.files.allocate(1, &high)
	if err != nil {
		return nil, nil, err
	}
	id := ids[0]
	item["successorId"] = id
	r := copyObject(item)
	for k, v := range (Object{"id": id, "revision": float64(0), "successorId": nil, "dependentIds": []any{}, "done": false, "dueAt": row["at"], "recurrence": rule, "recurrenceParentId": item["id"], "recurrenceIndex": number(item["recurrenceIndex"]) + 1, "createdAt": now, "updatedAt": now, "completedAt": nil, "archivedAt": nil}) {
		r[k] = v
	}
	if r["recurrenceSeriesId"] == nil {
		r["recurrenceSeriesId"] = uuid()
	}
	event, err := s.event(r, "created", now, context)
	if err != nil {
		return nil, nil, err
	}
	return r, []any{event}, nil
}
func (s *store) create(input, context Object) (Object, error) {
	requestID, inputHash := trim(text(input["requestId"])), createInputHash(input)
	if saved, err := s.files.created(requestID, inputHash); err != nil || saved != nil {
		return publicCreated(saved), err
	}
	if err := s.files.prepare(); err != nil {
		return nil, err
	}
	now := s.files.now()
	stored, err := s.fields(input)
	if err != nil {
		return nil, err
	}
	done := input["done"] == true
	// Calendar work yields to other creates. Recheck the receipt after every yield,
	// immediately before the non-yielding commit, so only one request can win.
	if saved, err := s.files.created(requestID, inputHash); err != nil || saved != nil {
		return publicCreated(saved), err
	}
	if err = s.validateDependencies(nil, array(stored["dependencyIds"]), done); err != nil {
		return nil, err
	}
	state, err := s.files.allocation()
	if err != nil {
		return nil, err
	}
	high := number(state["sortHighWater"])
	if input["sortOrder"] == nil {
		if err = s.files.iterate(false, nil, func(r Object) { high = max(high, number(r["sortOrder"])) }); err != nil {
			return nil, err
		}
	}
	order := input["sortOrder"]
	if order == nil {
		order = high + 1
	}
	if !finite(order) {
		return nil, errors.New("sortOrder must be finite")
	}
	sortOrder := number(order)
	ids, err := s.files.allocate(1, &sortOrder)
	if err != nil {
		return nil, err
	}
	item := stored
	for k, v := range (Object{"id": ids[0], "revision": float64(0), "successorId": nil, "dependentIds": []any{}, "done": done, "sortOrder": order, "createdAt": now, "updatedAt": now, "completedAt": nil, "archivedAt": nil, "recurrenceSeriesId": nil, "recurrenceParentId": nil, "recurrenceIndex": float64(0)}) {
		item[k] = v
	}
	if done {
		item["completedAt"] = now
	}
	if input["archived"] == true {
		item["archivedAt"] = now
	}
	if truthy(stored["recurrence"]) {
		item["recurrenceSeriesId"] = uuid()
	}
	var next Object
	events := []any{}
	if done {
		next, events, err = s.successor(item, now, context)
		if err != nil {
			return nil, err
		}
	}
	// Calendar work yields to other creates. Recheck the receipt after every yield,
	// immediately before the non-yielding commit, so only one request can win.
	if saved, err := s.files.created(requestID, inputHash); err != nil || saved != nil {
		return publicCreated(saved), err
	}
	if err = s.validateDependencies(nil, array(stored["dependencyIds"]), done); err != nil {
		return nil, err
	}
	created, err := s.event(item, "created", now, context)
	if err != nil {
		return nil, err
	}
	writes := []any{item}
	if next != nil {
		writes = append(writes, next)
	}
	events = append([]any{created}, events...)
	var receipt Object
	if requestID != "" {
		receipt = Object{"requestId": requestID, "inputHash": inputHash, "todoId": item["id"]}
	}
	if err = s.commit(writes, []any{}, events, receipt); err != nil {
		return nil, err
	}
	return publicItem(item), nil
}
func (s *store) update(id any, patch, context Object) (Object, error) {
	for {
		if err := s.files.prepare(); err != nil {
			return nil, err
		}
		current, err := s.get(id)
		if err != nil || current == nil {
			return nil, err
		}
		now := s.files.now()
		input := maps.Clone(current)
		for k, v := range patch {
			input[k] = v
		}
		if v, exists := patch["title"]; exists && v == nil {
			input["title"] = ""
		}
		stored, err := s.fields(input)
		if err != nil {
			return nil, err
		}
		done := current["done"] == true
		if v, exists := patch["done"]; exists {
			done = v == true
		}
		changed := !sameDependencies(array(stored["dependencyIds"]), array(current["dependencyIds"]))
		if err = s.validateDependencies(id, array(stored["dependencyIds"]), done && (current["done"] != true || changed)); err != nil {
			return nil, err
		}
		item := copyObject(current)
		for k, v := range stored {
			item[k] = v
		}
		item["revision"] = number(current["revision"]) + 1
		item["done"] = done
		item["updatedAt"] = now
		if patch["sortOrder"] != nil {
			item["sortOrder"] = patch["sortOrder"]
		}
		if done {
			if item["completedAt"] == nil {
				item["completedAt"] = now
			}
		} else {
			item["completedAt"] = nil
		}
		if v, exists := patch["archived"]; exists {
			if v == true {
				if item["archivedAt"] == nil {
					item["archivedAt"] = now
				}
			} else {
				item["archivedAt"] = nil
			}
		}
		if item["recurrenceSeriesId"] == nil && truthy(stored["recurrence"]) {
			item["recurrenceSeriesId"] = uuid()
		}
		if !finite(item["sortOrder"]) {
			return nil, errors.New("sortOrder must be finite")
		}
		if item["sortOrder"] != current["sortOrder"] {
			high := number(item["sortOrder"])
			if _, err = s.files.allocate(0, &high); err != nil {
				return nil, err
			}
		}
		var next Object
		events := []any{}
		if done && truthy(item["recurrence"]) {
			next, events, err = s.successor(item, now, context)
			if err != nil {
				return nil, err
			}
		}
		if err = s.files.prepare(); err != nil {
			return nil, err
		}
		latest, readErr := s.get(id)
		if readErr != nil {
			return nil, readErr
		}
		if latest == nil || latest["revision"] != current["revision"] {
			continue
		}
		if err = s.validateDependencies(id, array(stored["dependencyIds"]), done && (current["done"] != true || changed)); err != nil {
			return nil, err
		}
		kind := "updated"
		if current["done"] != true && done {
			kind = "completed"
		} else if current["done"] == true && !done {
			kind = "reopened"
		}
		event, err := s.event(item, kind, now, context)
		if err != nil {
			return nil, err
		}
		writes := []any{item}
		if next != nil {
			writes = append(writes, next)
		}
		events = append([]any{event}, events...)
		if err = s.commit(writes, []any{}, events); err != nil {
			return nil, err
		}
		return publicItem(item), nil
	}
}

func sameDependencies(a, b []any) bool {
	if len(a) != len(b) {
		return false
	}
	ids := make(map[float64]bool, len(a))
	for _, id := range a {
		ids[number(id)] = true
	}
	for _, id := range b {
		if !ids[number(id)] {
			return false
		}
	}
	return true
}
func (s *store) delete(id any, context Object) (bool, error) {
	if err := s.files.prepare(); err != nil {
		return false, err
	}
	current, err := s.get(id)
	if err != nil || current == nil {
		return false, err
	}
	now := s.files.now()
	writes, events := []any{}, []any{}
	related := append([]any{}, array(current["dependentIds"])...)
	for _, k := range []string{"recurrenceParentId", "successorId"} {
		if truthy(current[k]) && !contains(related, current[k]) {
			related = append(related, current[k])
		}
	}
	for _, other := range related {
		item, err := s.get(other)
		if err != nil {
			return false, err
		}
		if item == nil || item["id"] == id {
			continue
		}
		changed := false
		if contains(array(item["dependencyIds"]), id) {
			item["dependencyIds"] = without(array(item["dependencyIds"]), id)
			item["updatedAt"] = now
			event, err := s.event(item, "updated", now, context)
			if err != nil {
				return false, err
			}
			events = append(events, event)
			changed = true
		}
		if item["recurrenceParentId"] == id {
			item["recurrenceParentId"] = nil
			changed = true
		}
		if item["successorId"] == id {
			item["successorId"] = nil
			changed = true
		}
		if changed {
			item["revision"] = number(item["revision"]) + 1
			writes = append(writes, item)
		}
	}
	if err = s.commit(writes, []any{id}, events); err != nil {
		return false, err
	}
	return true, nil
}
