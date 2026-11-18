package conversations

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"sort"
	"syscall"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func autonomyRest(value any) float64 {
	if text, ok := value.(string); ok {
		text = j.Trim(text)
		if !decimalNumber.MatchString(text) {
			return 5
		}
		value = j.Number(text)
	}
	n, ok := value.(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		return 5
	}
	return math.Min(480, math.Max(0, n))
}

func (a *autonomyRequest) schedulePath() (string, error) {
	scope := obj(a.q.Get("scope"))
	kind := str(scope.Get("kind"))
	if kind != "generic" && kind != "user" {
		return "", errors.New("Invalid autonomy scope")
	}
	name := kind
	if scope.Has("topic") {
		if kind != "generic" {
			return "", errors.New("Only generic autonomy has subconscious topics")
		}
		key, err := autonomyTopicKey(scope.Get("topic"))
		if err != nil {
			return "", err
		}
		name = "topic-" + key
	}
	root, err := filepath.Abs(str(a.q.Get("directory")))
	if err != nil {
		return "", err
	}
	if err := a.directory(root); err != nil {
		return "", stateStorage(err)
	}
	dir := filepath.Join(root, "autonomy")
	if err := a.directory(dir); err != nil {
		return "", stateStorage(err)
	}
	return filepath.Join(dir, name+".json"), nil
}

func autonomyTimestamp(v any) bool { return v == nil || (safeInt(v) && num(v) >= 0) }

func autonomyMinutes(v any) bool {
	return isNumber(v) && !math.IsNaN(num(v)) && !math.IsInf(num(v), 0) && num(v) >= 0 && num(v) <= 480
}

func (a *autonomyRequest) readSchedule(path string) (row *Object, err error) {
	defer func() { err = stateStorage(err) }()
	data, err := storage.ReadRegularFile(path)
	if errors.Is(err, storage.ErrNotRegular) || errors.Is(err, syscall.ELOOP) {
		return nil, errors.New("Chat records must be regular files")
	}
	files := obj(a.guard.Get("files"))
	if os.IsNotExist(err) && !files.Has(path) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// Visible data from an interrupted publication becomes authoritative only after confirmation.
	hash := autonomyHash(string(data))
	if files.Get(path) != hash {
		if err = storage.ConfirmPublication(path); err != nil {
			return nil, err
		}
		files.Set(path, hash)
	}
	return decodeSchedule(data)
}

func decodeSchedule(data []byte) (*Object, error) {
	value, err := Decode(data)
	row := obj(value)
	valid := err == nil && row != nil && row.Has("nextWakeAt") && row.Has("completedAt") && row.Has("lastRestMinutes") && row.Has("cycle") && autonomyTimestamp(row.Get("nextWakeAt")) && autonomyTimestamp(row.Get("completedAt")) && (row.Get("lastRestMinutes") == nil || autonomyMinutes(row.Get("lastRestMinutes")))
	if cycle := obj(row.Get("cycle")); row.Get("cycle") == nil {
		valid = valid && row.Get("nextWakeAt") != nil
	} else {
		valid = valid && cycle != nil && isString(cycle.Get("runId")) && safeInt(cycle.Get("startedAt"))
		requests, ok := cycle.Get("requests").([]any)
		valid = valid && ok
		for _, value := range requests {
			request := obj(value)
			valid = valid && isString(request.Get("id")) && autonomyMinutes(request.Get("minutes"))
		}
	}
	if !valid {
		return nil, errors.New("Autonomy schedule is unreadable; it has not been replaced")
	}
	return row, nil
}

func (a *autonomyRequest) saveSchedule(path string, row *Object) (err error) {
	defer func() { err = stateStorage(err) }()
	if err := storage.MkdirAllDurable(filepath.Dir(path), 0700, (*os.File).Sync); err != nil {
		return err
	}
	if err := a.directory(str(a.q.Get("directory"))); err != nil {
		return err
	}
	if err := a.directory(filepath.Dir(path)); err != nil {
		return err
	}
	data := append(Encode(row), '\n')
	published, err := storage.WriteFile(path, data, false)
	a.retry = a.retry || published
	if published {
		obj(a.guard.Get("files")).Set(path, autonomyHash(string(data)))
	}
	if err != nil && published {
		obj(a.guard.Get("files")).Set(path, true)
	}
	return err
}

func (a *autonomyRequest) schedule() (any, error) {
	path, err := a.schedulePath()
	if err != nil {
		return nil, err
	}
	row, err := a.readSchedule(path)
	if err != nil {
		return nil, err
	}
	command := str(a.q.Get("command"))
	now, interval := num(a.q.Get("now")), num(a.q.Get("intervalMs"))
	scope := obj(a.q.Get("scope"))
	ensure := func() error {
		if row == nil {
			at := now + interval
			if scope.Has("topic") {
				at = now
			}
			row = New("nextWakeAt", at, "completedAt", nil, "lastRestMinutes", nil, "cycle", nil)
			return a.saveSchedule(path, row)
		}
		if row.Get("cycle") == nil && row.Get("completedAt") != nil {
			at := math.Max(num(row.Get("nextWakeAt")), num(row.Get("completedAt"))+interval)
			if at != num(row.Get("nextWakeAt")) {
				row.Set("nextWakeAt", at)
				return a.saveSchedule(path, row)
			}
		}
		return nil
	}
	switch command {
	case "read":
		return row, nil
	case "ensure":
		err = ensure()
		return row, err
	case "begin":
		if cycle := obj(row.Get("cycle")); cycle != nil {
			if cycle.Get("runId") == a.q.Get("runId") && cycle.Get("startedAt") == a.q.Get("now") {
				return nil, nil
			}
			return nil, errors.New("An autonomy cycle is already in progress")
		}
		next := New("nextWakeAt", nil, "completedAt", row.Get("completedAt"), "lastRestMinutes", row.Get("lastRestMinutes"), "cycle", New("runId", a.q.Get("runId"), "startedAt", now, "requests", []any{}))
		return nil, a.saveSchedule(path, next)
	case "request":
		cycle := obj(row.Get("cycle"))
		if cycle.Get("runId") != a.q.Get("runId") {
			return nil, errors.New("Rest can only be chosen during the current autonomous cycle")
		}
		for _, value := range arr(cycle.Get("requests")) {
			if request := obj(value); request.Get("id") == a.q.Get("id") {
				return request.Get("minutes"), nil
			}
		}
		minutes := autonomyRest(a.q.Get("minutes"))
		cycle.Set("requests", append(arr(cycle.Get("requests")), New("id", a.q.Get("id"), "minutes", minutes)))
		return minutes, a.saveSchedule(path, row)
	case "complete":
		cycle := obj(row.Get("cycle"))
		if cycle == nil {
			if row != nil && row.Get("completedAt") == a.q.Get("now") {
				return row, nil
			}
			return nil, errors.New("No autonomous cycle to complete")
		}
		if expected := a.q.Get("expectedRunId"); expected != nil && cycle.Get("runId") != expected {
			return nil, errors.New("Autonomy cycle changed; completion will retry")
		}
		var minutes any
		requests := arr(cycle.Get("requests"))
		if len(requests) > 0 {
			minutes = obj(requests[len(requests)-1]).Get("minutes")
		}
		row = New("nextWakeAt", now+math.Max(interval, math.Floor(num(minutes)*60000+0.5)), "completedAt", now, "lastRestMinutes", minutes, "cycle", nil)
		return row, a.saveSchedule(path, row)
	case "defer":
		if err = ensure(); err != nil {
			return nil, err
		}
		if row.Get("cycle") == nil {
			row.Set("nextWakeAt", now+interval)
			err = a.saveSchedule(path, row)
		}
		return nil, err
	}
	return nil, errors.New("Unknown autonomy schedule operation")
}

func (a *autonomyRequest) scheduleFor(entry *Object, command string, fields *Object) (any, error) {
	previous := a.q
	a.q = New("scope", entry.Get("scope"), "directory", entry.Get("directory"), "intervalMs", obj(entry.Get("scope")).Get("intervalMs"), "command", command).Merge(fields)
	defer func() { a.q = previous }()
	return a.schedule()
}

func (a *autonomyRequest) scopeKey(entry *Object) (string, error) {
	scope := obj(entry.Get("scope"))
	previous := a.q
	a.q = New("kind", scope.Get("kind"), "userId", entry.Get("canonicalUserId"))
	if scope.Has("topic") {
		a.q.Set("topic", scope.Get("topic"))
	}
	id, _, err := a.sessionID()
	a.q = previous
	return str(scope.Get("userId")) + ":" + id, err
}

// Each scope is observed independently; damaged storage cannot block its neighbors.
func (a *autonomyRequest) observe() (any, error) {
	entries := []any{}
	for _, value := range arr(a.q.Get("entries")) {
		entry := obj(clone(value))
		row, err := a.scheduleFor(entry, "ensure", New("now", a.q.Get("now")))
		if err != nil {
			entry.Set("error", err.Error())
		} else {
			entry.Set("record", row)
			state := obj(row)
			entry.Set("observeBusy", state.Get("cycle") != nil || num(state.Get("nextWakeAt")) <= num(a.q.Get("now")))
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

func (a *autonomyRequest) plan() (any, error) {
	now := num(a.q.Get("now"))
	fairness := obj(clone(a.q.Get("fairness")))
	if fairness == nil {
		fairness = New("order", float64(0), "served", New())
	}
	served := fairness.Ensure("served")
	waiting := []*Object{}
	diagnostics := []any{}
	retry := false
	for _, value := range arr(a.q.Get("entries")) {
		entry := obj(value)
		problem := str(entry.Get("error"))
		var row *Object
		if problem == "" {
			current, err := a.scheduleFor(entry, "read", nil)
			row = obj(current)
			if err != nil {
				problem = err.Error()
			} else if row == nil {
				problem = "Autonomy schedule disappeared; retry after restoring it"
			}
		}
		if problem == "" && row.Get("cycle") != nil {
			cycle := obj(row.Get("cycle"))
			observed := obj(obj(entry.Get("record")).Get("cycle"))
			if cycle.Get("runId") != observed.Get("runId") || entry.Get("completedAt") == nil {
				retry = true
				continue
			}
			completed, err := a.scheduleFor(entry, "complete", New("expectedRunId", cycle.Get("runId"), "now", entry.Get("completedAt")))
			if err != nil {
				problem = err.Error()
			} else {
				row = obj(completed)
			}
		}
		if problem != "" {
			diagnostics = append(diagnostics, New("scope", entry.Get("scope"), "error", problem))
			retry = true
			continue
		}
		key, err := a.scopeKey(entry)
		if err != nil {
			diagnostics = append(diagnostics, New("scope", entry.Get("scope"), "error", err.Error()))
			retry = true
			continue
		}
		waiting = append(waiting, New("entry", entry, "at", row.Get("nextWakeAt"), "key", key))
	}
	sort.SliceStable(waiting, func(i, k int) bool {
		left, right := waiting[i], waiting[k]
		if num(left.Get("at")) != num(right.Get("at")) {
			return num(left.Get("at")) < num(right.Get("at"))
		}
		return num(served.Get(str(left.Get("key")))) < num(served.Get(str(right.Get("key"))))
	})
	needsObservation := false
	for _, item := range waiting {
		if num(item.Get("at")) > now {
			continue
		}
		entry := obj(item.Get("entry"))
		if !entry.Has("busy") {
			needsObservation = true
			continue
		}
		if truth(entry.Get("busy")) {
			retry = true
			continue
		}
		order := num(fairness.Get("order")) + 1
		fairness.Set("order", order)
		served.Set(str(item.Get("key")), order)
		delay := float64(0)
		if retry {
			delay = 1000
		}
		return New("entry", entry, "delay", delay, "fairness", fairness, "errors", diagnostics), nil
	}
	delay := float64(60000)
	if needsObservation {
		return New("entry", nil, "delay", float64(0), "fairness", fairness, "errors", diagnostics), nil
	}
	if retry {
		delay = 1000
	}
	for _, item := range waiting {
		if delta := num(item.Get("at")) - now; delta > 0 {
			delay = math.Min(delay, delta)
		}
	}
	return New("entry", nil, "delay", delay, "fairness", fairness, "errors", diagnostics), nil
}

func (a *autonomyRequest) settle() (any, error) {
	entry := obj(a.q.Get("entry"))
	value, err := a.scheduleFor(entry, "read", nil)
	if err != nil {
		return nil, err
	}
	row := obj(value)
	command := ""
	fields := New("now", a.q.Get("now"))
	if truth(a.q.Get("failed")) {
		if row.Get("cycle") == nil {
			command = "defer"
		}
	} else if !truth(a.q.Get("ran")) {
		if truth(a.q.Get("busy")) {
			return float64(1000), nil
		}
		command = "defer"
	} else if row.Get("cycle") != nil && a.q.Get("completedAt") != nil {
		command = "complete"
		fields = New("now", a.q.Get("completedAt"), "expectedRunId", a.q.Get("expectedRunId"))
	}
	if command != "" {
		_, err = a.scheduleFor(entry, command, fields)
	}
	return a.q.Get("delay"), err
}
