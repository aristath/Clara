package conversations

import (
	"errors"
	"math"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The early pass needs no action inventory while the actual chat still runs.
// The guarded job request restores retained action observations before admission.
func followUpStep(root string, q *Object, store *jobStore) (bool, any, error) {
	result := New("delay", float64(1000))
	id := str(q.Get("sessionId"))
	document, err := Read(root, id)
	if err != nil {
		return false, nil, err
	}
	if document == nil {
		return false, nil, errors.New("Follow-up conversation is unavailable; recovery will retry")
	}
	chat := obj(document.Get("chat"))
	value, err := followUpValue(chat)
	if err != nil {
		return false, nil, err
	}
	if value == nil || (value.Get("status") != "pending" && value.Get("status") != "claimed") {
		return false, result, nil
	}
	cancel := func() (bool, any, error) {
		next := value.Copy()
		next.Set("status", "cancelled")
		return false, result, followUpSave(root, document, next)
	}
	if !followUpAvailable(chat, truth(q.Get("locked"))) {
		return cancel()
	}
	runs := obj(obj(chat.Get("state")).Get("runs"))
	if value.Get("status") == "claimed" {
		registered := false
		for _, v := range arr(chat.Get("messages")) {
			registered = registered || obj(v).Get("request_id") == "run:"+str(value.Get("runId"))
		}
		if !registered && runs.Has(str(value.Get("runId"))) {
			run := obj(runs.Get(str(value.Get("runId"))))
			if run.Get("id") != value.Get("runId") || (run.Get("refId") != nil && run.Get("refId") != id) {
				return false, nil, errors.New("Follow-up run registration is unreadable; recovery will retry")
			}
			registered = true
		}
		if registered {
			next := value.Copy()
			next.Set("status", "finished")
			return false, result, followUpSave(root, document, next)
		}
	}
	invalidated := invalidateFollowUp(chat, chat)
	if invalidated != chat {
		return cancel()
	}
	pendingInput, err := pendingChatInput(chat, num(value.Get("lastUserId")))
	if err != nil {
		return false, nil, err
	}
	if pendingInput {
		return cancel()
	}
	if q.Get("runStatus") == "running" {
		return false, result, nil
	}
	source := obj(runs.Get(str(value.Get("sourceRunId"))))
	if source == nil || source.Get("id") != value.Get("sourceRunId") || (source.Get("refId") != nil && source.Get("refId") != id) {
		return false, nil, errors.New("Follow-up source run is unavailable; recovery will retry")
	}
	if source.Get("status") == "running" {
		return false, result, nil
	}
	if source.Get("status") == "error" || source.Get("status") == "cancelled" || source.Get("status") == "interrupted" {
		return cancel()
	}
	finished := j.Number(source.Get("updatedAt"))
	if source.Get("status") != "done" || !followUpFinite(finished) {
		return false, nil, errors.New("Follow-up source completion is unreadable; recovery will retry")
	}
	if store == nil {
		return true, nil, nil
	}
	jobs, pending, err := store.sessionWork(id, num(value.Get("startedAt")))
	if err != nil {
		return false, nil, err
	}
	if pending {
		return false, result, nil
	}
	completedAt := num(finished)
	for _, v := range runs.Values() {
		r := obj(v)
		if r.Get("refId") == nil || r.Get("refId") == id {
			created := j.Number(r.Get("createdAt"))
			if !followUpFinite(created) {
				return false, nil, errors.New("Follow-up run timing is unreadable; recovery will retry")
			}
			if num(created) < num(value.Get("startedAt")) {
				continue
			}
			if r.Get("status") == "running" {
				return false, result, nil
			}
			if r.Get("status") == "error" || r.Get("status") == "cancelled" || r.Get("status") == "interrupted" {
				return cancel()
			}
			updated := j.Number(r.Get("updatedAt"))
			if r.Get("status") != "done" || !followUpFinite(updated) {
				return false, nil, errors.New("Follow-up run completion is unreadable; recovery will retry")
			}
			completedAt = math.Max(completedAt, num(updated))
		}
	}
	for _, v := range jobs {
		completedAt = math.Max(completedAt, num(obj(v).Get("updatedAt")))
	}
	if value.Get("dueAt") == nil {
		sourceMessage := followUpMessage(chat, value.Get("sourceMessageId"))
		if sourceMessage.Get("state") != "final" {
			return false, result, nil
		}
		value = value.Copy()
		requests := arr(value.Get("requests"))
		seconds := num(obj(requests[len(requests)-1]).Get("seconds"))
		due := completedAt + math.Min(math.MaxFloat64-completedAt, seconds*1000)
		if due < 0 || math.IsNaN(due) || math.IsInf(due, 0) {
			return false, nil, errors.New("Follow-up deadline is unreadable; recovery will retry")
		}
		value.Set("dueAt", due)
		value.Set("sourceHash", followUpHash(sourceMessage))
		if err = followUpSave(root, document, value); err != nil {
			return false, nil, err
		}
		document, err = Read(root, id)
		if err != nil {
			return false, nil, err
		}
		chat = obj(document.Get("chat"))
	}
	if remaining := num(value.Get("dueAt")) - store.files.now; remaining > 0 {
		result.Set("delay", math.Min(1000, remaining))
		return false, result, nil
	}
	messages := arr(chat.Get("messages"))
	if len(messages) == 0 {
		return cancel()
	}
	anchor := obj(messages[len(messages)-1])
	if anchor.Get("role") != "assistant" || anchor.Get("state") != "final" {
		return cancel()
	}
	value = value.Copy()
	runId, ok := value.Get("runId").(string)
	if !ok {
		runId, err = jobUUID()
		if err != nil {
			return false, nil, err
		}
	}
	value.Set("status", "claimed")
	value.Set("runId", runId)
	if err = followUpSave(root, document, value); err != nil {
		return false, nil, err
	}
	input := []any{}
	for _, v := range messages {
		m := obj(v)
		input = append(input, New("id", m.Get("id"), "role", m.Get("role"), "content", m.Get("content")))
	}
	body := New("sessionId", id, "messages", input, "newThoughtMessageId", anchor.Get("id"), "followUp", true)
	if agent := obj(chat.Get("metadata")).Get("agent_id"); agent != nil {
		body.Set("agentId", agent)
	}
	result.Set("run", New("body", body, "runId", runId))
	return false, result, nil
}
