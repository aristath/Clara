package conversations

import (
	"errors"
	"os"
	"regexp"
	"slices"
	"sort"
	"strconv"

	storage "github.com/aristath/go-storage"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

var inspectionID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,180}$`)

type inspectionError struct {
	status  int
	message string
}

func (e *inspectionError) Error() string                { return e.message }
func inspectionDenied(status int, message string) error { return &inspectionError{status, message} }

type inspectedRead struct {
	chat *Object
	err  error
}
type inspectedFile struct {
	id             string
	chat, metadata *Object
	err            error
}

// Each query reuses its own reads; nothing is retained beyond the existing native guard.
type inspection struct {
	a     *autonomyRequest
	reads map[string]inspectedRead
}

func (a *autonomyRequest) inspect() (any, error) {
	i := &inspection{a: a, reads: map[string]inspectedRead{}}
	value, err := i.run()
	var denied *inspectionError
	if errors.As(err, &denied) {
		return New("error", denied.message, "status", denied.status), nil
	}
	return value, err
}
func (i *inspection) read(directory, id string) (*Object, error) {
	key := directory + "\x00" + id
	if saved, ok := i.reads[key]; ok {
		return saved.chat, saved.err
	}
	var chat *Object
	err := i.a.chatDirectories(directory)
	if err == nil {
		var row *Object
		row, err = i.a.stateRead(directory, id)
		if row != nil {
			chat = obj(row.Get("chat"))
		}
	}
	i.reads[key] = inspectedRead{chat, err}
	return chat, err
}
func (i *inspection) inventory() ([]inspectedFile, error) {
	directory := str(i.a.q.Get("directory"))
	if err := i.a.chatDirectories(directory); err != nil {
		return nil, err
	}
	files, err := scanFiles(directory)
	if err != nil {
		return nil, err
	}
	order := collate.New(language.Und)
	sort.SliceStable(files, func(a, b int) bool {
		return order.CompareString(str(obj(files[a]).Get("id")), str(obj(files[b]).Get("id"))) < 0
	})
	rows := []inspectedFile{}
	for _, value := range files {
		file := obj(value)
		id := str(file.Get("id"))
		chat, err := i.read(directory, id)
		metadata := obj(chat.Get("metadata"))
		if err != nil {
			if text, e := readText(str(file.Get("path"))); e == nil {
				metadata, _ = ParseMetadata(text)
			}
		}
		rows = append(rows, inspectedFile{id, chat, metadata, err})
	}
	return rows, nil
}
func (i *inspection) kind(metadata *Object) (string, error) {
	visited := map[string]bool{}
	delegated := false
	for metadata != nil {
		id := str(metadata.Get("id"))
		if visited[id] {
			return "", nil
		}
		visited[id] = true
		meta := obj(metadata.Get("meta"))
		kind := ""
		if thoughtMetadata(meta) {
			kind = "thought"
		}
		system := obj(parseAutonomyMetadata(string(Encode(meta))).Get("system"))
		if system.Get("autonomyKind") == "generic" && system.Get("ownerUserId") == "clara" {
			kind = "autonomy"
		}
		if kind != "" {
			if delegated {
				return "worker", nil
			}
			return kind, nil
		}
		system = obj(meta.Get("system"))
		if !worker(meta) || system.Get("ownerUserId") != "clara" || !truth(system.Get("parentSessionId")) {
			return "", nil
		}
		parent, err := i.read(str(i.a.q.Get("directory")), str(system.Get("parentSessionId")))
		if err != nil {
			return "", err
		}
		metadata = obj(parent.Get("metadata"))
		delegated = true
	}
	return "", nil
}
func (i *inspection) locked(metadata *Object, user, directory string) (bool, error) {
	visited := map[string]bool{}
	for metadata != nil {
		id := str(metadata.Get("id"))
		if visited[id] {
			return true, nil
		}
		visited[id] = true
		meta := obj(metadata.Get("meta"))
		if obj(meta.Get("privacy")).Get("private") == true && !slices.Contains(arr(obj(i.a.q.Get("unlocked")).Get(user)), any(id)) {
			return true, nil
		}
		if !worker(meta) {
			return false, nil
		}
		system := obj(meta.Get("system"))
		if system.Get("ownerUserId") != user {
			return true, nil
		}
		if !truth(system.Get("parentSessionId")) {
			return false, nil
		}
		parent, err := i.read(directory, str(system.Get("parentSessionId")))
		if err != nil {
			return true, err
		}
		metadata = obj(parent.Get("metadata"))
		if metadata == nil {
			return true, nil
		}
	}
	return false, nil
}
func (i *inspection) session(id string) (*Object, error) {
	if !inspectionID.MatchString(id) {
		return nil, inspectionDenied(404, "Private session not found")
	}
	chat, err := i.read(str(i.a.q.Get("directory")), id)
	if err != nil {
		return nil, err
	}
	kind, err := i.kind(obj(chat.Get("metadata")))
	if err != nil {
		return nil, err
	}
	if chat == nil || kind == "" {
		return nil, inspectionDenied(404, "Private session not found")
	}
	locked, err := i.locked(obj(chat.Get("metadata")), "clara", str(i.a.q.Get("directory")))
	if err != nil {
		return nil, err
	}
	if locked {
		return nil, inspectionDenied(423, "Private session is locked")
	}
	return chat, nil
}
func (i *inspection) source(chat *Object) *Object {
	raw := obj(obj(obj(chat.Get("metadata")).Get("meta")).Get("innerThought")).Get("source")
	source := obj(raw)
	if !truth(raw) {
		return nil
	}
	inaccessible := New("status", "inaccessible")
	user := str(i.a.q.Get("primaryUserId"))
	if source.Get("userId") != user {
		return inaccessible
	}
	directory := str(i.a.q.Get("sourceDirectory"))
	origin, err := i.read(directory, str(source.Get("sessionId")))
	if err != nil {
		return inaccessible
	}
	if origin == nil {
		return New("status", "missing")
	}
	metadata := obj(origin.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	locked, err := i.locked(metadata, user, directory)
	if err != nil || locked || thoughtMetadata(meta) || worker(meta) || parseAutonomyMetadata(string(Encode(meta))) != nil {
		return inaccessible
	}
	return New("status", "available", "id", metadata.Get("id"), "name", metadata.Get("name"), "archived", metadata.Get("archived_at") != nil)
}
func (i *inspection) summary(chat *Object) (*Object, error) {
	m := obj(chat.Get("metadata"))
	state := obj(obj(m.Get("meta")).Get("innerThought"))
	kind, err := i.kind(m)
	if err != nil {
		return nil, err
	}
	status := state.Get("status")
	if status == nil {
		status = "available"
		if m.Get("archived_at") != nil {
			status = "archived"
		}
	}
	return New("id", m.Get("id"), "name", m.Get("name"), "kind", kind, "createdAt", m.Get("created_at"), "updatedAt", m.Get("updated_at"), "archivedAt", m.Get("archived_at"), "status", status, "pauseReason", state.Get("pauseReason"), "source", i.source(chat)), nil
}

// Legacy state blocks accept the same array collections as Object.values in Core.
func inspectionRecords(value any) *Object {
	if records := obj(value); records != nil {
		return records
	}
	records := New()
	for index, row := range arr(value) {
		records.Set(strconv.Itoa(index), row)
	}
	return records
}
func inspectedFields(row *Object, keys ...string) *Object {
	out := New()
	for _, key := range keys {
		if row.Has(key) {
			out.Set(key, row.Get(key))
		}
	}
	return out
}
func inspectedJob(job *Object) *Object {
	out := inspectedFields(job, "id", "name")
	owner := obj(job.Get("owner"))
	if owner.Has("sessionId") {
		out.Set("sessionId", owner.Get("sessionId"))
	}
	out.Merge(inspectedFields(job, "status", "createdAt", "updatedAt", "deliveredAt"))
	out.Set("outcome", obj(job.Get("summary")).Get("outcomePreview"))
	out.Set("eventStatus", obj(job.Get("event")).Get("status"))
	return out
}
func (i *inspection) run() (any, error) {
	q := i.a.q
	command, id := str(q.Get("command")), str(q.Get("id"))
	if command == "sessions" {
		files, err := i.inventory()
		if err != nil {
			return nil, err
		}
		sessions, warnings := []any{}, []any{}
		for _, file := range files {
			if file.chat == nil && file.err == nil {
				continue
			}
			kind, err := i.kind(file.metadata)
			if file.err != nil || err != nil {
				warnings = append(warnings, "A private conversation is unreadable; its files have not been changed.")
				continue
			}
			if kind == "" || kind == "worker" {
				continue
			}
			locked, err := i.locked(file.metadata, "clara", str(q.Get("directory")))
			if err != nil {
				warnings = append(warnings, "A private conversation is unreadable; its files have not been changed.")
				continue
			}
			if locked {
				continue
			}
			summary, err := i.summary(file.chat)
			if err != nil {
				return nil, err
			}
			sessions = append(sessions, summary)
		}
		order := collate.New(language.Und)
		sort.SliceStable(sessions, func(a, b int) bool {
			x, y := obj(sessions[a]), obj(sessions[b])
			for _, key := range []string{"updatedAt", "createdAt"} {
				if num(x.Get(key)) != num(y.Get(key)) {
					return num(x.Get(key)) > num(y.Get(key))
				}
			}
			return order.CompareString(str(x.Get("id")), str(y.Get("id"))) < 0
		})
		return New("sessions", sessions, "warnings", warnings), nil
	}
	chat, err := i.session(id)
	if err != nil {
		return nil, err
	}
	switch command {
	case "admit":
		return nil, nil
	case "result":
		key := str(q.Get("key"))
		row := obj(inspectionRecords(obj(chat.Get("state")).Get("results")).Get(key))
		if !inspectionID.MatchString(key) || row.Get("id") != key || row.Get("sessionId") != id || !isString(row.Get("content")) {
			return nil, inspectionDenied(404, "Result not found")
		}
		return New("content", row.Get("content")), nil
	case "job":
		key := str(q.Get("key"))
		if !jobIDPattern.MatchString(key) {
			return nil, inspectionDenied(404, "Job not found")
		}
		for _, items := range actionMaps(chat) {
			action := obj(items.Get(key))
			if action == nil {
				continue
			}
			job, err := parseJob(action.Get("meta"))
			if err != nil {
				return nil, err
			}
			if !jobOwnership(job, key, id) || obj(job.Get("owner")).Get("userId") != "clara" {
				return nil, inspectionDenied(404, "Job not found")
			}
			payloads := obj(action.Get("payloads"))
			return New("record", job, "job", inspectedJob(job), "arguments", obj(payloads.Get("args.json")).Get("value"), "result", obj(payloads.Get("result.json")).Get("value"), "resultAvailable", obj(payloads.Get("result.json")).Get("value") != nil), nil
		}
		return nil, inspectionDenied(404, "Job unavailable")
	case "detail":
		return i.detail(chat)
	}
	return nil, errors.New("Unknown inspection query")
}
func (i *inspection) detail(chat *Object) (any, error) {
	id := str(obj(chat.Get("metadata")).Get("id"))
	own, err := i.summary(chat)
	if err != nil {
		return nil, err
	}
	files, err := i.inventory()
	if err != nil {
		return nil, err
	}
	warnings, children, jobs, runs, queue, results, messages, pendingRunIDs := []any{}, []any{}, []any{}, []any{}, []any{}, []any{}, []any{}, []any{}
	for _, file := range files {
		for _, items := range actionMaps(file.chat) {
			for _, key := range items.Keys() {
				job, err := parseJob(obj(items.Get(key)).Get("meta"))
				if err != nil || !jobOwnership(job, key, file.id) {
					warnings = append(warnings, "An action record is unavailable.")
					continue
				}
				owner := obj(job.Get("owner"))
				if owner.Get("userId") == "clara" && owner.Get("sessionId") == id {
					jobs = append(jobs, inspectedJob(job))
					if jobPending(job) {
						pendingRunIDs = append(pendingRunIDs, owner.Get("runId"))
					}
				}
			}
		}
		meta := obj(file.metadata.Get("meta"))
		if worker(meta) && obj(meta.Get("system")).Get("parentSessionId") == id {
			child, err := i.session(file.id)
			if err != nil {
				warnings = append(warnings, "A delegated session is unavailable.")
				continue
			}
			summary, err := i.summary(child)
			if err != nil {
				warnings = append(warnings, "A delegated session is unavailable.")
				continue
			}
			children = append(children, summary)
		}
	}
	state := obj(chat.Get("state"))
	for _, value := range inspectionRecords(state.Get("runs")).Values() {
		row := obj(value)
		if row.Get("refId") == id {
			runs = append(runs, inspectedFields(row, "id", "status", "createdAt", "updatedAt", "error"))
		}
	}
	for _, value := range inspectionRecords(state.Get("queue")).Values() {
		row := obj(value)
		if row.Get("session_id") == id {
			out := inspectedFields(row, "id", "status")
			if row.Has("run_id") {
				out.Set("runId", row.Get("run_id"))
			}
			out.Merge(inspectedFields(row, "error"))
			queue = append(queue, out)
		}
	}
	for _, value := range inspectionRecords(state.Get("results")).Values() {
		row := obj(value)
		if row.Get("sessionId") != id {
			warnings = append(warnings, "A saved result is unavailable.")
			continue
		}
		results = append(results, inspectedFields(row, "id", "sizeBytes", "expiresAt"))
	}
	for _, value := range arr(chat.Get("messages")) {
		messages = append(messages, obj(value).Without("compact", "actions"))
	}
	sort.SliceStable(jobs, func(a, b int) bool { return num(obj(jobs[a]).Get("createdAt")) < num(obj(jobs[b]).Get("createdAt")) })
	sort.SliceStable(runs, func(a, b int) bool { return num(obj(runs[a]).Get("createdAt")) < num(obj(runs[b]).Get("createdAt")) })
	var schedule, contribution any
	if own.Get("kind") == "autonomy" && own.Get("archivedAt") == nil {
		system := obj(parseAutonomyMetadata(string(Encode(obj(chat.Get("metadata")).Get("meta")))).Get("system"))
		scope := New("kind", "generic")
		if system.Has("topic") {
			scope.Set("topic", system.Get("topic"))
		}
		reader := &autonomyRequest{q: New("directory", i.a.q.Get("scheduleDirectory"), "scope", scope), guard: i.a.guard}
		path, err := reader.schedulePath()
		if err == nil {
			var data []byte
			data, err = storage.ReadRegularFile(path)
			if os.IsNotExist(err) && !obj(i.a.guard.Get("files")).Has(path) {
				err = nil
			} else if err == nil {
				var row *Object
				row, err = decodeSchedule(data)
				if err == nil {
					schedule = inspectedFields(row, "nextWakeAt", "completedAt", "lastRestMinutes")
					if !obj(i.a.guard.Get("files")).Has(path) {
						obj(i.a.guard.Get("files")).Set(path, true)
					}
				}
			}
		}
		if err != nil {
			warnings = append(warnings, "The autonomy schedule is unavailable.")
		}
	}
	if obj(own.Get("source")).Get("status") == "available" {
		origin, err := i.read(str(i.a.q.Get("sourceDirectory")), str(obj(own.Get("source")).Get("id")))
		if err != nil {
			return nil, err
		}
		for _, value := range arr(obj(obj(origin.Get("metadata")).Get("meta")).Get("innerContributions")) {
			row := obj(value)
			if row.Get("id") == id && isString(row.Get("text")) && isNumber(row.Get("createdAt")) {
				contribution = inspectedFields(row, "text", "createdAt")
				break
			}
		}
	}
	unique := []any{}
	for _, warning := range warnings {
		if !slices.Contains(unique, warning) {
			unique = append(unique, warning)
		}
	}
	return New("session", own, "messages", messages, "runs", runs, "jobs", jobs, "children", children, "queue", queue, "schedule", schedule, "contribution", contribution, "results", results, "warnings", unique, "pendingRunIds", pendingRunIDs), nil
}
