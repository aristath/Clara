package playbooks

import (
	"crypto/rand"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	j "github.com/aristath/go-storage/jsonvalue"
)

func uuid() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func activeWork(status string) bool { return includes(status, "queued", "claimed", "running") }
func terminalRun(status string) bool {
	return includes(status, "succeeded", "failed", "cancelled", "interrupted")
}
func completionStatus(status string) string {
	if status == "succeeded" {
		return "done"
	}
	if status == "cancelled" {
		return "cancelled"
	}
	return "error"
}
func sortBy(items []any, field string, descending bool) {
	sort.SliceStable(items, func(i, k int) bool {
		a, b := object(items[i]), object(items[k])
		x, y := number(a.Get(field)), number(b.Get(field))
		if x != y {
			if descending {
				return x > y
			}
			return x < y
		}
		return number(a.Get("order")) < number(b.Get("order"))
	})
}

// Buffer.compare uses UTF-8 replacement for unmatched JavaScript surrogates.
func bufferLess(a, b string) bool {
	for len(a) > 0 && len(b) > 0 {
		left, leftSize := j.Rune(a)
		right, rightSize := j.Rune(b)
		if left >= 0xd800 && left <= 0xdfff {
			left = utf8.RuneError
		}
		if right >= 0xd800 && right <= 0xdfff {
			right = utf8.RuneError
		}
		if left != right {
			return left < right
		}
		a, b = a[leftSize:], b[rightSize:]
	}
	return len(a) < len(b)
}
func (f *Files) allWork(active bool) ([]any, error) {
	items, err := f.metadata("queue", active)
	if err != nil {
		return nil, err
	}
	sortBy(items, "createdAt", false)
	return items, nil
}
func (f *Files) work(meta *Object) (any, error) {
	if meta == nil {
		return nil, nil
	}
	inputs, err := f.read(queuePath(text(meta.Get("id")))+"/inputs.json", false)
	if err != nil {
		return nil, err
	}
	result := meta.Without("order")
	result.Set("inputs", inputs)
	return result, nil
}
func (f *Files) run(meta *Object) (any, error) {
	if meta == nil {
		return nil, nil
	}
	path := runPath(text(meta.Get("id")))
	inputs, err := f.read(path+"/inputs.json", false)
	if err != nil {
		return nil, err
	}
	artifacts, err := f.read(path+"/artifacts.json", false)
	if err != nil {
		return nil, err
	}
	result := meta.Without("order")
	result.Set("inputs", inputs)
	result.Set("outputArtifacts", artifacts)
	return result, nil
}
func (f *Files) saveWork(meta *Object) (any, error) {
	if err := f.write(queuePath(text(meta.Get("id")))+"/meta.json", meta); err != nil {
		return nil, err
	}
	return f.work(meta)
}
func (f *Files) getWork(id string) (any, error) {
	value, err := f.read(queuePath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	return f.work(object(value))
}
func inputs(value any) (*Object, error) {
	o, err := NormalizeInputs(value, "inputs")
	if o == nil && err == nil {
		o = j.New()
	}
	return o, err
}

func (f *Files) enqueue(input *Object, now float64) (any, error) {
	if err := f.admission(); err != nil {
		return nil, err
	}
	dedupe := first(input.Get("dedupeKey"))
	if dedupe != nil {
		existing, err := f.findActive("dedupeKey", text(dedupe))
		if err != nil || existing != nil {
			return existing, err
		}
	}
	id := text(input.Get("id"))
	if input.Get("id") == nil {
		id = uuid()
	}
	current, err := f.read(queuePath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	if current != nil {
		return nil, fmt.Errorf("Work item already exists: %s", id)
	}
	order, err := f.allocate("nextOrder")
	if err != nil {
		return nil, err
	}
	meta := j.New(
		"id", id,
		"scheduleId", input.Get("scheduleId"),
		"playbookId", input.Get("playbookId"),
		"runAsUserId", input.Get("runAsUserId"),
		"title", first(input.Get("title")),
		"dedupeKey", dedupe,
		"priority", fallback(j.Number(input.Get("priority")), float64(0)),
		"reasoningEffort", first(input.Get("reasoningEffort")),
		"status", "queued",
		"eligibleAt", fallback(j.Number(input.Get("eligibleAt")), now),
		"claimedAt", nil,
		"startedAt", nil,
		"finishedAt", nil,
		"error", nil,
		"createdAt", now,
		"updatedAt", now,
		"order", order,
	)
	in, err := inputs(input.Get("inputs"))
	if err != nil {
		return nil, err
	}
	if err = f.write(queuePath(id)+"/inputs.json", in); err != nil {
		return nil, err
	}
	return f.saveWork(meta)
}
func (f *Files) claim(now float64) (any, error) {
	if f.ambiguous() {
		return nil, nil
	}
	items, err := f.metadata("queue", true)
	if err != nil {
		return nil, err
	}
	candidates := []any{}
	for _, value := range items {
		m := object(value)
		id := text(m.Get("id"))
		if text(m.Get("status")) == "queued" && number(m.Get("eligibleAt")) <= now && !f.blocked(queuePath(id)) && !f.blocked(runPath(id)) {
			candidates = append(candidates, m)
		}
	}
	sort.SliceStable(candidates, func(i, k int) bool {
		a, b := object(candidates[i]), object(candidates[k])
		x, y := number(j.Number(a.Get("priority"))), number(j.Number(b.Get("priority")))
		if x != y {
			return x > y
		}
		x, y = number(a.Get("createdAt")), number(b.Get("createdAt"))
		if x != y {
			return x < y
		}
		return number(a.Get("order")) < number(b.Get("order"))
	})
	for _, value := range candidates {
		m := object(value)
		next := m.Copy().Merge(j.New("status", "claimed", "claimedAt", now, "updatedAt", now))
		result, e := f.work(next)
		if e != nil {
			if !isStorage(e) {
				return nil, e
			}
			f.deferRecovery("work", text(m.Get("id")), now)
			f.warn("Playbook work "+text(m.Get("id"))+" deferred until its inputs recover", e)
			continue
		}
		if err := f.write(queuePath(text(m.Get("id")))+"/meta.json", next); err != nil {
			return nil, err
		}
		return result, nil
	}
	return nil, nil
}
func (f *Files) findActive(field, id string) (any, error) {
	items, err := f.allWork(true)
	if err != nil {
		return nil, err
	}
	for _, value := range items {
		meta := object(value)
		if meta.Get(field) == id {
			return f.work(meta)
		}
	}
	return nil, nil
}
func (f *Files) running(id string, now float64) (any, error) {
	value, err := f.read(queuePath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	meta := object(value)
	if meta == nil || meta.Get("status") != "claimed" {
		return nil, nil
	}
	return f.saveWork(meta.Copy().Merge(j.New("status", "running", "startedAt", now, "updatedAt", now)))
}
func (f *Files) finish(id, status string, cause any, now float64) (any, error) {
	value, err := f.read(queuePath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	meta := object(value)
	if meta == nil || !activeWork(text(meta.Get("status"))) {
		return nil, nil
	}
	return f.saveWork(meta.Copy().Merge(j.New("status", status, "error", cause, "finishedAt", now, "updatedAt", now)))
}
func (f *Files) createRun(input *Object, now float64) (any, error) {
	id := text(input.Get("id"))
	if input.Get("id") == nil {
		id = uuid()
	}
	existing, err := f.read(runPath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, fmt.Errorf("Playbook run already exists: %s", id)
	}
	order, err := f.allocate("nextOrder")
	if err != nil {
		return nil, err
	}
	meta := j.New(
		"id", id,
		"order", order,
		"playbookId", input.Get("playbookId"),
		"playbookHash", input.Get("playbookHash"),
		"reasoningEffort", first(input.Get("reasoningEffort")),
		"mode", input.Get("mode"),
		"triggeringUserId", input.Get("triggeringUserId"),
		"runAsUserId", input.Get("runAsUserId"),
		"title", first(input.Get("title")),
		"status", fallback(input.Get("status"), "queued"),
		"currentStepId", nil,
		"error", nil,
		"workItemId", input.Get("workItemId"),
		"createdAt", now,
		"startedAt", nil,
		"completedAt", nil,
		"updatedAt", now,
	)
	in, err := inputs(input.Get("inputs"))
	if err != nil {
		return nil, err
	}
	for _, entry := range []struct {
		path  string
		value any
	}{{"inputs.json", in}, {"artifacts.json", []any{}}, {"meta.json", meta}} {
		if err := f.write(runPath(id)+"/"+entry.path, entry.value); err != nil {
			return nil, err
		}
	}
	return f.run(meta)
}
func (f *Files) getRun(id string) (any, error) {
	value, err := f.read(runPath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	return f.run(object(value))
}
func (f *Files) updateRun(id string, patch *Object, now float64) (any, error) {
	value, err := f.read(runPath(id)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	meta := object(value)
	if meta == nil {
		return nil, nil
	}
	next := meta.Copy().Merge(patch.Without("outputArtifacts"))
	next.Set("updatedAt", now)
	for _, field := range []string{"reasoningEffort", "title"} {
		if patch.Has(field) {
			next.Set(field, first(patch.Get(field)))
		}
	}
	if patch.Has("outputArtifacts") {
		if err := f.write(runPath(id)+"/artifacts.json", patch.Get("outputArtifacts")); err != nil {
			return nil, err
		}
	}
	if err := f.write(runPath(id)+"/meta.json", next); err != nil {
		return nil, err
	}
	if terminalRun(text(next.Get("status"))) && text(next.Get("workItemId")) != "" {
		if _, err := f.finish(text(next.Get("workItemId")), completionStatus(text(next.Get("status"))), next.Get("error"), now); err != nil {
			return nil, err
		}
	}
	return f.run(next)
}
func (f *Files) getStep(run, step string) (any, error) {
	path := stepPath(run, step)
	value, err := f.read(path+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	meta := object(value)
	if meta == nil {
		return nil, nil
	}
	artifacts, err := f.read(path+"/artifacts.json", false)
	if err != nil {
		return nil, err
	}
	return meta.Copy().Merge(object(artifacts)), nil
}
func (f *Files) upsertStep(input *Object, now float64) (any, error) {
	run, step := text(input.Get("runId")), text(input.Get("stepId"))
	existing, err := f.read(runPath(run)+"/meta.json", true)
	if err != nil {
		return nil, err
	}
	if existing == nil {
		return nil, fmt.Errorf("Missing playbook run %s", run)
	}
	value, err := f.getStep(run, step)
	if err != nil {
		return nil, err
	}
	current := object(value)
	next := j.New(
		"runId", run,
		"stepId", step,
		"stepType", input.Get("stepType"),
		"status", fallback(input.Get("status"), "pending"),
		"inputArtifacts", fallback(input.Get("inputArtifacts"), fallback(current.Get("inputArtifacts"), []any{})),
		"outputArtifacts", fallback(input.Get("outputArtifacts"), fallback(current.Get("outputArtifacts"), []any{})),
		"timeoutSeconds", current.Get("timeoutSeconds"),
		"retryCount", fallback(j.Number(input.Get("retryCount")), fallback(current.Get("retryCount"), float64(0))),
		"requiresLlm", fallback(current.Get("requiresLlm"), false),
		"waitedForIdle", fallback(current.Get("waitedForIdle"), false),
		"resumePolicy", fallback(input.Get("resumePolicy"), fallback(current.Get("resumePolicy"), "auto")),
		"idempotencyKey", current.Get("idempotencyKey"),
		"error", current.Get("error"),
		"startedAt", current.Get("startedAt"),
		"completedAt", current.Get("completedAt"),
		"updatedAt", now,
	)
	for _, field := range []string{"timeoutSeconds", "requiresLlm", "waitedForIdle", "idempotencyKey", "error", "startedAt", "completedAt"} {
		if input.Has(field) {
			def := any(nil)
			v := input.Get(field)
			if field == "requiresLlm" || field == "waitedForIdle" {
				def = false
				v = j.Bool(v)
			} else if includes(field, "timeoutSeconds", "startedAt", "completedAt") {
				v = j.Number(v)
			}
			next.Set(field, fallback(v, def))
		}
	}
	artifacts := j.New("inputArtifacts", next.Get("inputArtifacts"), "outputArtifacts", next.Get("outputArtifacts"))
	if err := f.write(stepPath(run, step)+"/artifacts.json", artifacts); err != nil {
		return nil, err
	}
	if err := f.write(stepPath(run, step)+"/meta.json", next.Without("inputArtifacts", "outputArtifacts")); err != nil {
		return nil, err
	}
	return next, nil
}
func (f *Files) listSteps(run string) ([]any, error) {
	dirs, err := f.directories(runPath(run) + "/steps")
	if err != nil {
		return nil, err
	}
	out := []any{}
	for _, name := range dirs {
		value, err := f.read(runPath(run)+"/steps/"+name+"/meta.json", false)
		if err != nil {
			return nil, err
		}
		step, err := f.getStep(run, text(object(value).Get("stepId")))
		if err != nil {
			return nil, err
		}
		out = append(out, step)
	}
	sort.SliceStable(out, func(i, k int) bool {
		a, b := object(out[i]), object(out[k])
		x, y := number(a.Get("updatedAt")), number(b.Get("updatedAt"))
		if x != y {
			return x < y
		}
		return bufferLess(text(a.Get("stepId")), text(b.Get("stepId")))
	})
	return out, nil
}
func (f *Files) appendEvent(run, kind string, payload any, step any, now float64) error {
	value, err := f.read(runPath(run)+"/meta.json", true)
	if err != nil {
		return err
	}
	if value == nil {
		return fmt.Errorf("Missing playbook run %s", run)
	}
	id, err := f.allocate("nextEventId")
	if err != nil {
		return err
	}
	event := j.New("id", id, "runId", run, "stepId", step, "eventType", kind, "payload", payload, "createdAt", now)
	path := eventPath(run, now, id)
	if err := f.write(path, event); err != nil {
		return err
	}
	output, ok := object(payload).Get("output").(string)
	if kind == "node:complete" && ok {
		if step != nil && text(step) != "" {
			if err := f.write(stepPath(run, text(step))+"/output.json", j.New("eventId", id, "output", output)); err != nil {
				return err
			}
		}
		if err := f.write(runPath(run)+"/last-output.json", j.New("path", path)); err != nil {
			return err
		}
	}
	return nil
}
func (f *Files) runOutput(run string) (any, error) {
	value, err := f.read(runPath(run)+"/last-output.json", true)
	if err != nil {
		return nil, err
	}
	pointer := object(value)
	if pointer == nil {
		return nil, nil
	}
	path := text(pointer.Get("path"))
	if !strings.HasPrefix(path, runPath(run)+"/events/") {
		return nil, errors.New("Invalid playbook output pointer")
	}
	value, err = f.read(path, false)
	if err != nil {
		return nil, err
	}
	event := object(value)
	payload := object(event.Get("payload"))
	output, ok := payload.Get("output").(string)
	if !ok {
		return nil, errors.New("Playbook final output is unavailable")
	}
	label := payload.Get("label")
	if _, ok := label.(string); !ok {
		label = event.Get("stepId")
	}
	return j.New("stepId", event.Get("stepId"), "label", label, "output", output), nil
}
func (f *Files) stepOutput(run, step string) (any, error) {
	value, err := f.read(stepPath(run, step)+"/output.json", true)
	if err != nil {
		return nil, err
	}
	return object(value).Get("output"), nil
}
func eventID(name string) float64 {
	if len(name) < 27 {
		return math.NaN()
	}
	n, err := strconv.ParseFloat(name[21:len(name)-5], 64)
	if err != nil {
		return math.NaN()
	}
	return n
}
func pageNumber(value any) float64 {
	if text, ok := value.(string); ok {
		if parsed, err := strconv.ParseFloat(strings.TrimSpace(text), 64); err == nil {
			return parsed
		}
	}
	return number(j.Number(value))
}
func limit(value any) float64 {
	n := math.Floor(pageNumber(value))
	if math.IsNaN(n) {
		return 0
	}
	if n < 1 {
		return 1
	}
	return n
}
func (f *Files) listEvents(run string, count float64, after any) ([]any, error) {
	names, err := f.entries(runPath(run) + "/events")
	if err != nil {
		return nil, err
	}
	if after != nil {
		cursor := pageNumber(after)
		found := -1
		for i, name := range names {
			if eventID(name) == cursor {
				found = i
				break
			}
		}
		if found >= 0 {
			names = names[found+1:]
		} else {
			out := []string{}
			for _, name := range names {
				if eventID(name) > cursor {
					out = append(out, name)
				}
			}
			names = out
		}
	}
	if float64(len(names)) > count {
		names = names[:int(count)]
	}
	out := []any{}
	for _, name := range names {
		value, err := f.read(runPath(run)+"/events/"+name, false)
		if err != nil {
			return nil, err
		}
		out = append(out, value)
	}
	return out, nil
}
func (f *Files) recoverWork(now float64) (any, error) {
	runs, err := f.metadata("runs", false)
	if err != nil {
		return nil, err
	}
	linked := map[string]*Object{}
	for _, v := range runs {
		m := object(v)
		if id := text(m.Get("workItemId")); id != "" {
			linked[id] = m
		}
	}
	items, err := f.allWork(true)
	if err != nil {
		return nil, err
	}
	recovered := []any{}
	for _, v := range items {
		m := object(v)
		id := text(m.Get("id"))
		existing := linked[id]
		if existing != nil && terminalRun(text(existing.Get("status"))) {
			next := m.Copy().Merge(j.New("status", completionStatus(text(existing.Get("status"))), "error", existing.Get("error"), "finishedAt", now, "updatedAt", now))
			if err := f.write(queuePath(id)+"/meta.json", next); err != nil {
				return nil, err
			}
			continue
		}
		if !includes(text(m.Get("status")), "claimed", "running") {
			continue
		}
		next := m.Copy().Merge(j.New("status", "queued", "claimedAt", nil, "startedAt", nil, "error", fallback(m.Get("error"), "Process restarted before this playbook work finished; queued to resume"), "updatedAt", now))
		if err := f.write(queuePath(id)+"/meta.json", next); err != nil {
			return nil, err
		}
		recovered = append(recovered, j.New("id", id, "scheduleId", m.Get("scheduleId")))
	}
	return recovered, nil
}
func (f *Files) recoverRun(id string, now float64) (any, error) {
	var recovered any
	_, err := f.atomic(uuid(), func() (any, error) {
		value, err := f.read(runPath(id)+"/meta.json", true)
		if err != nil {
			return nil, err
		}
		meta := object(value)
		if meta == nil {
			return nil, storageError("Deferred playbook run is unavailable: "+id, nil)
		}
		if terminalRun(text(meta.Get("status"))) {
			return nil, nil
		}
		queued := false
		if id := text(meta.Get("workItemId")); id != "" {
			value, err := f.read(queuePath(id)+"/meta.json", true)
			if err != nil {
				return nil, err
			}
			queued = object(value).Get("status") == "queued"
		}
		if meta.Get("status") == "queued" && queued {
			return nil, nil
		}
		if _, err := f.run(meta); err != nil {
			return nil, err
		}
		steps, err := f.listSteps(text(meta.Get("id")))
		if err != nil {
			return nil, err
		}
		status := "interrupted"
		message := "Process restarted before this playbook run finished"
		patch := j.New("status", status, "currentStepId", nil)
		if queued {
			patch.Set("status", "queued")
			message += "; queued to resume"
		} else {
			patch.Set("completedAt", now)
		}
		patch.Set("error", fallback(meta.Get("error"), message))
		next, err := f.updateRun(text(meta.Get("id")), patch, now)
		if err != nil {
			return nil, err
		}
		for _, step := range steps {
			m := object(step)
			if includes(text(m.Get("status")), "pending", "running", "waiting") {
				input := m.Copy().Merge(j.New("status", "interrupted", "completedAt", fallback(m.Get("completedAt"), now), "error", fallback(m.Get("error"), "Process restarted before this playbook step finished")))
				if _, err := f.upsertStep(input, now); err != nil {
					return nil, err
				}
			}
		}
		recovered = next
		return nil, nil
	})
	return recovered, err
}
func (f *Files) recoverRuns(now float64) (any, error) {
	recovered := []any{}
	runs, err := f.metadata("runs", true)
	if err != nil {
		return nil, err
	}
	sortBy(runs, "createdAt", false)
	for _, value := range runs {
		id := text(object(value).Get("id"))
		next, err := f.recoverRun(id, now)
		if next != nil {
			recovered = append(recovered, next)
		}
		if err != nil {
			if !isStorage(err) {
				return nil, err
			}
			f.deferRecovery("run", id, now)
			f.warn("Playbook run "+id+" recovery deferred", err)
		}
	}
	return recovered, nil
}
func (f *Files) prune(protected []any, now float64) (any, error) {
	if err := f.admission(); err != nil {
		return nil, err
	}
	type record struct {
		meta    *Object
		links   map[string]bool
		expired bool
	}
	records := map[string]*record{}
	order := []string{}
	protectedIDs := map[string]bool{}
	for _, v := range protected {
		protectedIDs[text(v)] = true
	}
	for _, kind := range []string{"queue", "runs"} {
		items, err := f.metadata(kind, false)
		if err != nil {
			return nil, err
		}
		for _, v := range items {
			m := object(v)
			id := text(m.Get("id"))
			path := runPath(id)
			terminal := terminalRun(text(m.Get("status")))
			finished := m.Get("completedAt")
			if kind == "queue" {
				path = queuePath(id)
				terminal = includes(text(m.Get("status")), "done", "error", "cancelled")
				finished = m.Get("finishedAt")
			}
			timestamp := number(m.Get("updatedAt"))
			if n, ok := finished.(float64); ok {
				timestamp = math.Max(timestamp, n)
			}
			records[path] = &record{m, map[string]bool{}, terminal && !math.IsInf(timestamp, 0) && !math.IsNaN(timestamp) && timestamp <= now-86400000 && !protectedIDs[id]}
			order = append(order, path)
		}
	}
	link := func(a, b string) {
		if records[a] != nil && records[b] != nil {
			records[a].links[b] = true
			records[b].links[a] = true
		}
	}
	for _, path := range order {
		record := records[path]
		if !strings.HasPrefix(path, "runs/") {
			continue
		}
		link(path, queuePath(text(record.meta.Get("id"))))
		if id, ok := record.meta.Get("workItemId").(string); ok {
			link(path, queuePath(id))
		}
		entries, err := f.entries(path + "/events")
		if err != nil {
			return nil, err
		}
		for _, name := range entries {
			value, err := f.read(path+"/events/"+name, false)
			if err != nil {
				return nil, err
			}
			event := object(value)
			id, ok := object(event.Get("payload")).Get("runId").(string)
			if event.Get("eventType") == "child_run" && ok {
				link(path, runPath(id))
			}
		}
	}
	retained := []string{}
	seen := map[string]bool{}
	for _, path := range order {
		if !records[path].expired {
			retained = append(retained, path)
			seen[path] = true
		}
	}
	for i := 0; i < len(retained); i++ {
		for path := range records[retained[i]].links {
			if !seen[path] {
				seen[path] = true
				retained = append(retained, path)
			}
		}
	}
	expired := []string{}
	for _, path := range order {
		if !seen[path] {
			expired = append(expired, path)
		}
	}
	if err := f.removeCompleted(expired); err != nil {
		return nil, err
	}
	return len(expired), nil
}
func arg(args []any, index int) any {
	if index < len(args) {
		return args[index]
	}
	return nil
}
func at(args []any, index int, now float64) float64 {
	if index >= len(args) {
		return now
	}
	return number(j.Number(args[index]))
}
func count(args []any, index, def int) float64 {
	if index >= len(args) {
		return float64(def)
	}
	return limit(args[index])
}
func (f *Files) call(op string, args []any, now float64) (any, error) {
	id := text(arg(args, 0))
	switch op {
	case "admitManualExecution":
		return f.admitManualExecution(object(arg(args, 0)), at(args, 1, now))
	case "cancelQueuedManualExecution":
		return f.cancelQueuedManualExecution(object(arg(args, 0)), at(args, 1, now))
	case "recordExecutionEvent":
		return f.executionEvent(id, object(arg(args, 1)), object(arg(args, 2)), arg(args, 3), arg(args, 4) == true, at(args, 5, now))
	case "prepareQueuedExecution":
		return f.prepareQueuedExecution(id, object(arg(args, 1)), arg(args, 2), at(args, 3, now))
	case "finishQueuedExecution":
		return f.finishQueuedExecution(id, text(arg(args, 1)), at(args, 2, now))
	case "interruptQueuedExecution":
		return f.interruptQueuedExecution(id, text(arg(args, 1)), at(args, 2, now))
	case "prepareNestedExecution":
		return f.prepareNestedExecution(object(arg(args, 0)), at(args, 1, now))
	case "claimQueuedExecution":
		busy, err := f.call("hasRunningWorkItems", nil, now)
		if err != nil || busy == true {
			return j.New("busy", busy), err
		}
		item, err := f.claim(at(args, 0, now))
		return j.New("item", item), err
	case "enqueueWorkItem":
		return f.enqueue(object(arg(args, 0)), at(args, 1, now))
	case "claimNextWorkItem":
		return f.claim(at(args, 0, now))
	case "getWorkItem":
		return f.getWork(id)
	case "getActiveWorkItemForSchedule":
		return f.findActive("scheduleId", id)
	case "getActiveWorkItemForPlaybook":
		return f.findActive("playbookId", id)
	case "getActiveWorkItemByDedupeKey":
		return f.findActive("dedupeKey", id)
	case "markWorkItemRunning":
		return f.running(id, at(args, 1, now))
	case "finishWorkItem":
		return f.finish(id, text(arg(args, 1)), arg(args, 2), at(args, 3, now))
	case "hasRunningWorkItems", "listRunningWorkItems", "listWorkItems":
		items, err := f.metadata("queue", op != "listWorkItems")
		if err != nil {
			return nil, err
		}
		if op != "hasRunningWorkItems" {
			sortBy(items, "createdAt", false)
		}
		out := []any{}
		for _, v := range items {
			m := object(v)
			if op != "listWorkItems" && !includes(text(m.Get("status")), "claimed", "running") {
				continue
			}
			if op == "hasRunningWorkItems" {
				return true, nil
			}
			value, err := f.work(m)
			if err != nil {
				return nil, err
			}
			out = append(out, value)
		}
		if op == "hasRunningWorkItems" {
			return false, nil
		}
		return out, nil
	case "createPlaybookRun":
		return f.createRun(object(arg(args, 0)), at(args, 1, now))
	case "getPlaybookRun":
		return f.getRun(id)
	case "updatePlaybookRun":
		return f.updateRun(id, object(arg(args, 1)), at(args, 2, now))
	case "listPlaybookRuns", "listActivePlaybookRuns":
		items, err := f.metadata("runs", op == "listActivePlaybookRuns")
		if err != nil {
			return nil, err
		}
		field := "updatedAt"
		if op == "listActivePlaybookRuns" {
			field = "createdAt"
		}
		sortBy(items, field, op == "listPlaybookRuns")
		if op == "listPlaybookRuns" {
			n := count(args, 0, 50)
			if n < float64(len(items)) {
				items = items[:int(n)]
			}
		}
		out := []any{}
		for _, v := range items {
			value, err := f.run(object(v))
			if err != nil {
				return nil, err
			}
			out = append(out, value)
		}
		return out, nil
	case "upsertPlaybookRunStep":
		return f.upsertStep(object(arg(args, 0)), at(args, 1, now))
	case "getPlaybookRunStep":
		return f.getStep(id, text(arg(args, 1)))
	case "listPlaybookRunSteps":
		return f.listSteps(id)
	case "prepareExecutionResume":
		return f.executionResume(id, object(arg(args, 1)), text(arg(args, 2)))
	case "appendPlaybookRunEvent":
		return nil, f.appendEvent(id, text(arg(args, 1)), arg(args, 2), arg(args, 3), at(args, 4, now))
	case "listPlaybookRunEvents":
		return f.listEvents(id, count(args, 1, 500), arg(args, 2))
	case "getPlaybookStepOutput":
		return f.stepOutput(id, text(arg(args, 1)))
	case "getPlaybookRunOutput":
		return f.runOutput(id)
	case "recoverInterruptedWorkItems":
		return f.recoverWork(at(args, 0, now))
	case "recoverInterruptedPlaybookRuns":
		return f.recoverRuns(at(args, 0, now))
	case "prune":
		return f.prune(array(arg(args, 0)), at(args, 1, now))
	}
	return nil, fmt.Errorf("Unknown playbook operation: %s", op)
}
