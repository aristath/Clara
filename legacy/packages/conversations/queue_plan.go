package conversations

import (
	"errors"
	"math"

	j "github.com/aristath/go-storage/jsonvalue"
)

func queueCutoff(chat *Object) float64 {
	value := obj(obj(chat.Get("metadata")).Get("meta")).Get("history_queue_cutoff")
	if value == nil {
		return 0
	}
	value = j.Number(value)
	if safeInt(value) && num(value) >= 0 {
		return num(value)
	}
	return math.NaN()
}
func queueOptions(row *Object) (*Object, error) {
	value, err := Decode([]byte(str(row.Get("options"))))
	if err != nil || obj(value) == nil {
		return nil, errors.New("Accepted queue options are unreadable; recovery will retry")
	}
	options := obj(value)
	if options.Has("resumeJobIds") {
		ids, ok := options.Get("resumeJobIds").([]any)
		if !ok {
			return nil, errors.New("Accepted recovery checkpoint is unreadable; recovery will retry")
		}
		for _, id := range ids {
			if !isString(id) {
				return nil, errors.New("Accepted recovery checkpoint is unreadable; recovery will retry")
			}
		}
	}
	return options, nil
}
func queueMergeRecovery(options *Object, jobs []any) *Object {
	merged := options.Copy()
	if len(jobs) > 0 {
		defaults := obj(obj(obj(jobs[0]).Get("owner")).Get("continuation"))
		if defaults != nil {
			merged = defaults.Copy().Merge(options)
		}
	}
	ids := []any{}
	seen := map[string]bool{}
	for _, id := range arr(options.Get("resumeJobIds")) {
		if !seen[str(id)] {
			seen[str(id)] = true
			ids = append(ids, id)
		}
	}
	for _, job := range jobs {
		id := obj(job).Get("id")
		if !seen[str(id)] {
			seen[str(id)] = true
			ids = append(ids, id)
		}
	}
	if len(ids) > 0 {
		merged.Set("resumeJobIds", ids)
	}
	return merged
}

// Live exclusion is supplied by Core. Canonical queue, run and action records
// decide admission; the caller starts the ordinary runner after the durable claim.
func queueStep(root string, q *Object, store *jobStore) (bool, any, error) {
	result := New()
	document, err := Read(root, str(q.Get("sessionId")))
	if err != nil {
		return false, nil, err
	}
	if document == nil {
		return false, nil, errors.New("Conversation queue is unavailable; recovery will retry")
	}
	chat := obj(document.Get("chat"))
	rows, err := queueRows(chat)
	if err != nil {
		return false, nil, err
	}
	var row *Object
	for _, candidate := range rows {
		if candidate.Get("status") != "done" && (row == nil || num(candidate.Get("id")) < num(row.Get("id"))) {
			row = candidate
		}
	}
	if row == nil {
		return false, result, nil
	}
	save := func(status string, errorValue any) (bool, any, error) {
		row.Set("status", status)
		row.Set("error", errorValue)
		return false, result, queueWrite(root, document, row)
	}
	cutoff := queueCutoff(chat)
	if math.IsNaN(cutoff) {
		return false, nil, errors.New("Conversation history cutoff is unreadable; recovery will retry")
	}
	if num(row.Get("id")) <= cutoff {
		return save("done", "Conversation history was edited")
	}
	if truth(q.Get("running")) || row.Get("status") == "failed" {
		return false, result, nil
	}
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	internal := worker(meta) || thoughtMetadata(meta)
	if truth(metadata.Get("archived_at")) || truth(meta.Get("deleted")) || truth(q.Get("locked")) || parseAutonomyMetadata(string(Encode(meta))) != nil || (internal && !truth(q.Get("privateEnabled"))) {
		return false, result, nil
	}
	options, err := queueOptions(row)
	if err != nil {
		return false, nil, err
	}
	runsValue := obj(chat.Get("state")).Get("runs")
	if runsValue != nil && obj(runsValue) == nil {
		return false, nil, errors.New("Queue run records are unreadable; recovery will retry")
	}
	payload, err := queuePayload(row)
	if err != nil {
		return false, nil, err
	}
	if row.Get("message_id") != nil {
		if err = queueLinkedInput(chat, row); err != nil {
			return false, nil, err
		}
	}
	var previous *Object
	if row.Get("status") == "running" && row.Get("run_id") != nil {
		previous = obj(obj(obj(chat.Get("state")).Get("runs")).Get(str(row.Get("run_id"))))
		if previous == nil {
			for _, value := range arr(chat.Get("messages")) {
				message := obj(value)
				if message.Get("request_id") != "run:"+str(row.Get("run_id")) {
					continue
				}
				unknown := len(obj(message.Get("actions")).Keys()) > 0
				for _, value := range arr(obj(message.Get("content")).Get("parts")) {
					part := obj(value)
					unknown = unknown || part.Get("type") != "text" || str(part.Get("text")) != ""
				}
				if unknown {
					return false, nil, errors.New("Queue run record is unavailable; restore it before retrying")
				}
			}
		}
		if previous != nil {
			if previous.Get("id") != row.Get("run_id") || (previous.Get("refId") != nil && previous.Get("refId") != row.Get("session_id")) {
				return false, nil, errors.New("Queue run ownership is unreadable; recovery will retry")
			}
			switch previous.Get("status") {
			case "done", "cancelled":
				return save("done", nil)
			case "error":
				return save("failed", fallback(previous.Get("error"), "error"))
			case "running":
				return false, result, nil
			case "interrupted":
			default:
				return false, nil, errors.New("Queue run outcome is unreadable; recovery will retry")
			}
		}
	}
	if store == nil {
		return true, nil, nil
	}
	if row.Get("status") == "running" && row.Get("run_id") != nil {
		value, err := store.run("recoveryJobs", []any{row.Get("run_id"), row.Get("session_id")})
		if err != nil {
			return false, nil, err
		}
		options = queueMergeRecovery(options, arr(value))
	}
	if options.Has("resumeJobIds") {
		for _, id := range arr(options.Get("resumeJobIds")) {
			job, err := store.metadata(str(id))
			if err != nil {
				return false, nil, err
			}
			if job == nil {
				return false, nil, errors.New("An accepted recovery job is unavailable; inspect the saved conversation before retrying")
			}
			owner := obj(job.Get("owner"))
			if owner.Get("sessionId") != row.Get("session_id") {
				return false, nil, errors.New("Accepted recovery job belongs to another conversation")
			}
			if !jobTerminal(job) {
				if encoded := string(Encode(options)); encoded != str(row.Get("options")) {
					row.Set("options", encoded)
					if err = queueWrite(root, document, row); err != nil {
						return false, nil, err
					}
				}
				return false, result, nil
			}
		}
	}
	notifyMessage := row.Get("message_id") == nil || (row.Get("status") == "running" && row.Get("run_id") != nil && previous == nil)
	var message *Object
	if row.Get("message_id") != nil {
		message = messageByID(chat, row.Get("message_id"))
		if message == nil || message.Get("role") != "user" {
			return false, nil, errors.New("Accepted queue message is unavailable; recovery will retry")
		}
	} else {
		chat, message, err = queueAppend(root, chat, row, payload, store.files.now)
		if err != nil {
			return false, nil, err
		}
	}
	runId := str(row.Get("run_id"))
	if runId == "" || previous != nil {
		runId, err = jobUUID()
		if err != nil {
			return false, nil, err
		}
	}
	row.Set("options", string(Encode(options)))
	row.Set("status", "running")
	row.Set("message_id", message.Get("id"))
	row.Set("run_id", runId)
	row.Set("error", nil)
	_, err = Write(root, queueWithRow(chat, row), false, "", str(document.Get("fingerprint")))
	if err != nil {
		return false, nil, err
	}
	body := options.Copy()
	if body.Get("agentId") == nil {
		body.Del("agentId")
	}
	body.Set("sessionId", row.Get("session_id"))
	messages := []any{}
	if len(arr(options.Get("resumeJobIds"))) == 0 {
		messages = append(messages, New("id", message.Get("id"), "role", "user", "content", payload))
	}
	body.Set("messages", messages)
	result.Set("notifyMessage", notifyMessage)
	result.Set("run", New("body", body, "runId", runId, "queueId", row.Get("id")))
	return false, result, nil
}
func (s *jobStore) queueRetry(q *Object) (any, error) {
	document, err := Read(s.files.chats, str(q.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	if document == nil {
		return false, nil
	}
	rows, err := queueRows(obj(document.Get("chat")))
	if err != nil {
		return nil, err
	}
	row := queueFind(rows, q)
	if row != nil && truth(q.Get("recovering")) && row.Get("status") == "queued" && row.Get("run_id") == nil {
		return true, ConfirmPublication(s.files.chats, str(q.Get("sessionId")))
	}
	if row == nil || row.Get("status") != "failed" {
		return false, nil
	}
	options, err := queueOptions(row)
	if err != nil {
		return nil, err
	}
	jobs := []any{}
	if row.Get("run_id") != nil {
		value, err := s.run("recoveryJobs", []any{row.Get("run_id"), row.Get("session_id")})
		if err != nil {
			return nil, err
		}
		jobs = arr(value)
	}
	// Retry retains the exact continuation options; only dispatch applies job defaults.
	merged := queueMergeRecovery(options, jobs)
	if ids := merged.Get("resumeJobIds"); ids != nil {
		options.Set("resumeJobIds", ids)
	}
	row.Set("status", "queued")
	row.Set("error", nil)
	row.Set("run_id", nil)
	row.Set("options", string(Encode(options)))
	return true, queueWrite(s.files.chats, document, row)
}
