package conversations

import (
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

const toolCheckpointPrefix = "Runtime tool checkpoint "

var checkpointPattern = regexp.MustCompile(`^checkpoint:[a-f0-9]{64}$`)

func (a *autonomyRequest) toolSessionRecords(session, field string) (*Object, error) {
	row, err := a.stateRead(str(a.q.Get("directory")), session)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, stateStorage(fmt.Errorf("Conversation records are not available; restore their saved conversation before retrying"))
	}
	return toolRecordMap(obj(row.Get("chat")), field)
}

func toolRecordMap(chat *Object, field string) (*Object, error) {
	value := obj(chat.Get("state")).Get(field)
	if value != nil && obj(value) == nil {
		return nil, stateStorage(fmt.Errorf("Conversation %s records are unreadable; restore them before retrying", field))
	}
	if value == nil {
		return New(), nil
	}
	return obj(value), nil
}

// Validate a requested record without turning a damaged value into absence.
func toolRecord(records *Object, id, session, field string) (*Object, error) {
	value := records.Get(id)
	if value == nil && !records.Has(id) {
		return nil, nil
	}
	record := obj(value)
	valid := record != nil
	if field == "results" {
		valid = valid && record.Get("id") == id && record.Get("sessionId") == session && isString(record.Get("content")) && record.Get("sha256") == autonomyHash(str(record.Get("content")))
	} else {
		ids, ok := record.Get("job_ids").([]any)
		valid = valid && ok && record.Get("session_id") == session
		keys := []string{}
		for _, value := range ids {
			valid = valid && isString(value)
			keys = append(keys, str(value))
		}
		sort.Strings(keys)
		valid = valid && checkpointID(session, slices.Compact(keys)) == id
		if versions := record.Get("versions"); versions != nil {
			valid = valid && obj(versions) != nil
			for _, value := range obj(versions).Values() {
				_, ok := value.([]any)
				valid = valid && ok
			}
		}
	}
	if !valid {
		return nil, stateStorage(fmt.Errorf("Conversation %s record %s is unreadable; restore it before retrying", field, id))
	}
	return record, nil
}

// These records use the existing raw state writer: no transcript mutation,
// read receipt, related-memory invalidation, or application notification.
func (a *autonomyRequest) toolResultSave(directory string, row, chat *Object) error {
	if err := a.directory(directory); err != nil {
		return stateStorage(err)
	}
	a.changed, a.retry = true, true
	_, err := Write(directory, chat, false, "", str(row.Get("fingerprint")))
	if err == nil {
		err = a.directory(directory)
	}
	return stateStorage(err)
}

func (a *autonomyRequest) toolRecords(field string) (*Object, error) {
	directory := str(a.q.Get("directory"))
	if err := a.directory(directory); err != nil {
		return nil, stateStorage(err)
	}
	files, err := scanFiles(directory)
	if err != nil {
		return nil, stateStorage(err)
	}
	result := New()
	for _, value := range files {
		row, err := a.stateRead(directory, str(obj(value).Get("id")))
		if err != nil {
			return nil, err
		}
		if row == nil {
			continue
		}
		records, err := toolRecordMap(obj(row.Get("chat")), field)
		if err != nil {
			return nil, err
		}
		for _, id := range records.Keys() {
			record, err := toolRecord(records, id, str(obj(value).Get("id")), field)
			if err != nil {
				return nil, err
			}
			if result.Has(id) {
				return nil, stateStorage(fmt.Errorf("Duplicate %s identity %s; restore its owning conversation", field, id))
			}
			result.Set(id, record)
		}
	}
	return result, nil
}

func (a *autonomyRequest) checkpointWrite(id string, record *Object, remove bool, previous *Object) error {
	directory, session := str(a.q.Get("directory")), str(record.Get("session_id"))
	row, err := a.stateRead(directory, session)
	if err != nil {
		return err
	}
	if row == nil {
		if remove {
			return nil
		}
		return stateStorage(fmt.Errorf("Conversation not found"))
	}
	chat := obj(clone(row.Get("chat")))
	records, err := toolRecordMap(chat, "checkpoints")
	if err != nil {
		return err
	}
	old := records.Get(id)
	if !(old == nil && previous == nil) && !j.DeepEqual(old, previous) && !(old != nil && !remove && j.DeepEqual(old, record)) {
		return stateStorage(fmt.Errorf("Checkpoint changed; retry against its current owner"))
	}
	if truth(a.q.Get("recovering")) && (remove && old == nil || !remove && j.DeepEqual(old, record)) {
		return a.stateConfirm(directory, row)
	}
	if remove {
		obj(obj(chat.Get("state")).Get("checkpoints")).Del(id)
	} else {
		chat.Ensure("state").Ensure("checkpoints").Set(id, record)
	}
	return a.toolResultSave(directory, row, chat)
}

func checkpointID(session string, ids []string) string {
	values := []any{}
	for _, id := range ids {
		values = append(values, id)
	}
	return "checkpoint:" + autonomyHash(string(Encode([]any{session, values})))
}

func (a *autonomyRequest) checkpointCreate(jobs *jobStore, ids []any) (string, error) {
	session, user := str(a.q.Get("sessionId")), str(a.q.Get("userId"))
	unique := []string{}
	rows := map[string]*Object{}
	for _, value := range ids {
		id := str(value)
		if slices.Contains(unique, id) {
			continue
		}
		job, err := jobs.metadata(id)
		if err != nil {
			return "", err
		}
		if job == nil {
			if a.q.Get("command") == "checkpoint-resume" {
				return "", jobStorage("Accepted job unavailable; restore its saved work before resuming")
			}
			continue
		}
		owner := obj(job.Get("owner"))
		if owner.Get("sessionId") != session || owner.Get("userId") != user {
			return "", fmt.Errorf("Tool recovery checkpoint does not belong to this conversation")
		}
		unique, rows[id] = append(unique, id), job
	}
	sort.Strings(unique)
	id := checkpointID(session, unique)
	records, err := a.toolSessionRecords(session, "checkpoints")
	if err != nil {
		return "", err
	}
	existing, err := toolRecord(records, id, session, "checkpoints")
	if err != nil {
		return "", err
	}
	if existing != nil {
		if truth(a.q.Get("recovering")) {
			row, err := a.stateRead(str(a.q.Get("directory")), session)
			if err != nil {
				return "", err
			}
			if row == nil {
				return "", stateStorage(fmt.Errorf("Checkpoint conversation is unavailable; restore it before retrying"))
			}
			if err := a.stateConfirm(str(a.q.Get("directory")), row); err != nil {
				return "", err
			}
		}
		return id, nil
	}
	priority := []string{"unknown", "failed", "running", "pending", "queued", "cancelled", "succeeded"}
	sort.SliceStable(unique, func(i, k int) bool {
		left, right := rows[unique[i]], rows[unique[k]]
		p := slices.Index(priority, str(left.Get("status"))) - slices.Index(priority, str(right.Get("status")))
		if p != 0 {
			return p < 0
		}
		return num(left.Get("updatedAt")) > num(right.Get("updatedAt"))
	})
	values := []any{}
	for _, id := range unique {
		values = append(values, id)
	}
	return id, a.checkpointWrite(id, New("session_id", session, "job_ids", values, "created_at", a.q.Get("now"), "presented", false), false, nil)
}

func (a *autonomyRequest) checkpointRecord(jobs *jobStore, id string, observations []any) (*Object, error) {
	if !checkpointPattern.MatchString(id) {
		return nil, fmt.Errorf("Invalid checkpoint ID")
	}
	session := str(a.q.Get("sessionId"))
	records, err := a.toolSessionRecords(session, "checkpoints")
	if err != nil {
		return nil, err
	}
	record, err := toolRecord(records, id, session, "checkpoints")
	if err != nil {
		return nil, err
	}
	if record != nil {
		if truth(a.q.Get("recovering")) {
			row, err := a.stateRead(str(a.q.Get("directory")), session)
			if err != nil {
				return nil, err
			}
			if row == nil {
				return nil, stateStorage(fmt.Errorf("Checkpoint conversation is unavailable; restore it before retrying"))
			}
			if err := a.stateConfirm(str(a.q.Get("directory")), row); err != nil {
				return nil, err
			}
		}
		return record, nil
	}
	row, err := a.stateRead(str(a.q.Get("directory")), session)
	if err != nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	candidates, observed := [][]any{}, []any{}
	collect := func(text string) {
		if !strings.HasPrefix(text, toolCheckpointPrefix+id+"\n") {
			return
		}
		value, err := Decode([]byte(text[strings.IndexByte(text, '\n')+1:]))
		if err != nil || obj(value).Get("checkpoint_id") != id {
			return
		}
		for _, job := range arr(obj(value).Get("jobs")) {
			observed = append(observed, obj(job).Get("job_id"))
		}
	}
	for _, text := range observations {
		collect(str(text))
	}
	for _, value := range obj(obj(chat.Get("state")).Get("queue")).Values() {
		options := obj(value).Get("options")
		if isString(options) {
			options, _ = Decode([]byte(str(options)))
		}
		if ids, ok := obj(options).Get("resumeJobIds").([]any); ok {
			candidates = append(candidates, ids)
		}
	}
	for _, value := range arr(chat.Get("messages")) {
		for _, part := range arr(obj(obj(value).Get("content")).Get("parts")) {
			p := obj(part)
			if p.Get("type") == "tool_result" && p.Get("id") == id && p.Get("name") == "runtime_checkpoint" {
				collect(str(p.Get("result")))
			}
		}
	}
	candidates = append(candidates, observed)
	for _, candidate := range candidates {
		ids := []string{}
		for _, value := range candidate {
			if isString(value) && !slices.Contains(ids, str(value)) {
				ids = append(ids, str(value))
			}
		}
		sort.Strings(ids)
		if checkpointID(session, ids) != id {
			continue
		}
		complete := true
		for _, id := range ids {
			row, err := jobs.metadata(id)
			if err != nil {
				return nil, err
			}
			if row == nil {
				complete = false
				break
			}
		}
		if !complete {
			continue
		}
		values := []any{}
		for _, id := range ids {
			values = append(values, id)
		}
		if _, err := a.checkpointCreate(jobs, values); err != nil {
			return nil, err
		}
		records, err = a.toolSessionRecords(session, "checkpoints")
		if err != nil {
			return nil, err
		}
		if record := obj(records.Get(id)); record != nil {
			return record, nil
		}
	}
	return nil, fmt.Errorf("Tool result '%s' is not available in this session", id)
}

func (a *autonomyRequest) checkpointPage(jobs *jobStore, id string) (*Object, error) {
	record, err := a.checkpointRecord(jobs, id, nil)
	if err != nil {
		return nil, err
	}
	records, err := a.toolSessionRecords(str(a.q.Get("sessionId")), "checkpoints")
	if err != nil {
		return nil, err
	}
	row, err := a.stateRead(str(a.q.Get("directory")), str(a.q.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	chat, entries, counts := obj(row.Get("chat")), []any{}, New()
	consumed := New()
	for _, key := range records.Keys() {
		checkpoint, err := toolRecord(records, key, str(a.q.Get("sessionId")), "checkpoints")
		if err != nil {
			return nil, err
		}
		versions := obj(checkpoint.Get("versions"))
		for _, job := range versions.Keys() {
			consumed.Set(job, append(arr(consumed.Get(job)), arr(versions.Get(job))...))
		}
	}
	firstSource := 1e100
	for _, value := range arr(record.Get("job_ids")) {
		id := str(value)
		job, err := jobs.metadata(id)
		if err != nil {
			return nil, err
		}
		if job == nil {
			return nil, jobStorage("Checkpoint job unavailable; restore its accepted work before retrying")
		}
		owner, summary := obj(job.Get("owner")), obj(job.Get("summary"))
		if owner.Get("sessionId") != a.q.Get("sessionId") || owner.Get("userId") != a.q.Get("userId") {
			return nil, fmt.Errorf("Tool recovery checkpoint does not belong to this conversation")
		}
		// Summary is bounded metadata, never the argument/result body.
		if summary == nil {
			summary, err = jobs.summary(id)
			if err != nil {
				return nil, err
			}
		}
		entry := New("job_id", id)
		seen := slices.ContainsFunc(arr(consumed.Get(id)), func(v any) bool { return j.DeepEqual(v, job.Get("updatedAt")) })
		var ok any
		if summary.Get("ok") != nil {
			if value, valid := summary.Get("ok").(bool); valid {
				ok = boolInt(value)
			} else {
				ok = j.Number(summary.Get("ok"))
			}
		}
		entry.Merge(New("tool", job.Get("name"), "status", job.Get("status"), "originating_message_id", owner.Get("messageId"), "arguments_preview", summary.Get("argumentsPreview"), "outcome_preview", summary.Get("outcomePreview"), "ok", ok, "updated_at", job.Get("updatedAt"), "incorporated", boolInt(seen)))
		entries = append(entries, entry)
		status := str(job.Get("status"))
		counts.Set(status, num(counts.Get(status))+1)
		if owner.Get("messageId") != nil && num(owner.Get("messageId")) < firstSource {
			firstSource = num(owner.Get("messageId"))
		}
	}
	var task any
	if firstSource < 1e100 {
		for _, value := range arr(chat.Get("messages")) {
			m := obj(value)
			if m.Get("role") == "user" && num(m.Get("id")) <= firstSource {
				task = m.Get("id")
			}
		}
	}
	offset := num(a.q.Get("offset"))
	budget := num(a.q.Get("budget"))
	page := New("checkpoint_id", id, "task_message_id", task, "previously_presented", record.Get("presented"), "total", len(entries), "counts", counts, "offset", offset, "jobs", []any{}, "next_offset", nil)
	items := []any{}
	for _, value := range entries[workflowSliceIndex(int(offset), len(entries)):] {
		entry := obj(value).Copy()
		id := str(entry.Get("job_id"))
		entry.Set("tool", PreviewText(str(entry.Get("tool")), 160))
		entry.Set("outcome_preview", PreviewText(str(entry.Get("outcome_preview")), 256))
		entry.Set("arguments_preview", PreviewText(str(entry.Get("arguments_preview")), 256))
		entry.Merge(New("arguments_id", "job:"+id+":arguments", "result_id", "job:"+id+":result", "record_id", "job:"+id+":record"))
		items = append(items, entry)
		page.Set("jobs", items)
		var next any
		if offset+float64(len(items)) < float64(len(entries)) {
			next = offset + float64(len(items))
		}
		page.Set("next_offset", next)
		if float64(len(j.UTF8(string(Encode(page))))) > budget {
			items = items[:len(items)-1]
			page.Set("jobs", items)
			page.Set("next_offset", offset+float64(len(items)))
			break
		}
	}
	return page, nil
}

func boolInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func (a *autonomyRequest) toolCheckpoints(jobs *jobStore) (any, error) {
	q, command := a.q, str(a.q.Get("command"))
	if command == "checkpoint-collapse" {
		indexes, ids := []any{}, []any{}
		var first *Object
		for index, value := range arr(q.Get("messages")) {
			message := obj(value)
			text, ok := message.Get("content").(string)
			if !ok || !strings.HasPrefix(text, toolCheckpointPrefix) {
				continue
			}
			if first == nil {
				first = message
			}
			indexes = append(indexes, float64(index))
			ids = append(ids, strings.SplitN(strings.TrimPrefix(text, toolCheckpointPrefix), "\n", 2)[0])
		}
		if first == nil {
			return nil, nil
		}
		defer func() { a.q = q }()
		id := ids[0]
		if len(ids) > 1 {
			a.q = q.Copy().Merge(New("command", "checkpoint-combine", "ids", ids))
			var err error
			id, err = a.toolCheckpoints(jobs)
			if err != nil {
				return nil, err
			}
		}
		a.q = q.Copy().Merge(New("command", "checkpoint-message", "id", id))
		content, err := a.toolCheckpoints(jobs)
		if err != nil {
			return nil, err
		}
		return New("indexes", indexes, "message", first.Copy().Merge(New("content", content)), "publish", len(ids) > 1), nil
	}
	if command == "reuse" {
		return a.reuseToolJob(jobs)
	}
	if command == "checkpoint-create" || command == "checkpoint-resume" {
		id, err := a.checkpointCreate(jobs, arr(q.Get("ids")))
		if err != nil || command == "checkpoint-create" {
			return id, err
		}
		q.Set("id", id)
		command = "checkpoint-message"
	}
	if command == "checkpoint-page" || command == "checkpoint-message" {
		if command == "checkpoint-message" {
			q.Set("offset", 0)
			q.Set("budget", max(256, num(q.Get("budget"))-128))
		}
		page, err := a.checkpointPage(jobs, str(q.Get("id")))
		if err != nil {
			return nil, err
		}
		if command == "checkpoint-page" {
			return page, nil
		}
		return toolCheckpointPrefix + str(q.Get("id")) + "\n" + strings.NewReplacer("<", `\u003c`, ">", `\u003e`, "&", `\u0026`).Replace(string(Encode(page))), nil
	}
	if command == "checkpoint-combine" {
		ids := []any{}
		row, err := a.stateRead(str(q.Get("directory")), str(q.Get("sessionId")))
		if err != nil {
			return nil, err
		}
		local := New()
		if row != nil {
			local, err = a.toolSessionRecords(str(q.Get("sessionId")), "checkpoints")
			if err != nil {
				return nil, err
			}
		}
		for _, value := range arr(q.Get("ids")) {
			record, failure := toolRecord(local, str(value), str(q.Get("sessionId")), "checkpoints")
			if failure != nil {
				return nil, failure
			}
			if record == nil {
				all, failure := a.toolRecords("checkpoints")
				if failure != nil {
					return nil, failure
				}
				record = obj(all.Get(str(value)))
			}
			if record == nil {
				record, err = a.checkpointRecord(jobs, str(value), nil)
			}
			if err != nil {
				return nil, err
			}
			if record.Get("session_id") != q.Get("sessionId") {
				return nil, fmt.Errorf("Tool recovery checkpoint does not belong to this conversation")
			}
			ids = append(ids, arr(record.Get("job_ids"))...)
		}
		return a.checkpointCreate(jobs, ids)
	}
	if command == "checkpoint-ack" {
		for _, value := range arr(q.Get("contents")) {
			text := str(value)
			if !strings.HasPrefix(text, toolCheckpointPrefix) {
				continue
			}
			parts := strings.SplitN(text[len(toolCheckpointPrefix):], "\n", 2)
			record, err := a.checkpointRecord(jobs, parts[0], arr(q.Get("contents")))
			if err != nil {
				return nil, err
			}
			if len(parts) != 2 {
				return nil, fmt.Errorf("Unexpected end of JSON input")
			}
			value, err := Decode([]byte(parts[1]))
			if err != nil {
				return nil, err
			}
			next := obj(clone(record))
			versions := next.Ensure("versions")
			for _, value := range arr(obj(value).Get("jobs")) {
				job := obj(value)
				id := str(job.Get("job_id"))
				if !slices.ContainsFunc(arr(record.Get("job_ids")), func(v any) bool { return v == id }) {
					return nil, fmt.Errorf("Job is outside this checkpoint")
				}
				values := arr(versions.Get(id))
				version := job.Get("updated_at")
				if !slices.ContainsFunc(values, func(v any) bool { return j.DeepEqual(v, version) }) {
					values = append(values, version)
				}
				versions.Set(id, values)
			}
			next.Set("presented", true)
			if err := a.checkpointWrite(parts[0], next, false, record); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
	records, err := a.toolRecords("checkpoints")
	if err != nil {
		return nil, err
	}
	for _, id := range records.Keys() {
		record := obj(records.Get(id))
		ids := arr(record.Get("job_ids"))
		for _, value := range ids {
			job, err := jobs.metadata(str(value))
			if err != nil {
				return nil, err
			}
			if job == nil {
				return nil, jobStorage("Checkpoint job unavailable; restore its accepted work before pruning")
			}
		}
		if len(ids) == 0 {
			if err := a.checkpointWrite(id, record, true, record); err != nil {
				return nil, err
			}
		}
	}
	return nil, nil
}
