package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"slices"
	"strings"
)

func chatRunMessage(chat *Object, request string) *Object {
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if message.Get("request_id") == request {
			return message
		}
	}
	return nil
}
func chatRunRecordValid(run *Object, id, session string) bool {
	return run != nil && run.Get("id") == id && run.Get("refId") == session && slices.Contains([]string{"running", "done", "error", "cancelled", "interrupted"}, str(run.Get("status")))
}
func chatRunRow(id, session, title string, sequence, now any) *Object {
	return New("id", id, "kind", "chat", "title", title, "refId", session, "status", "running", "summary", nil, "error", nil, "createdAt", now, "updatedAt", now, "sequenceId", sequence)
}
func (a *autonomyRequest) chatRunNewMessage(directory string, chat *Object, request string, now float64) (*Object, error) {
	id, err := runStore(New("op", "next-id", "directory", directory))
	if err != nil {
		return nil, stateStorage(err)
	}
	message := New("id", id, "session_id", obj(chat.Get("metadata")).Get("id"), "role", "assistant", "content", New("version", 1, "parts", []any{}), "created_at", float64(int64(now/1000)*1000), "state", "streaming", "finalized_at", nil, "request_id", request)
	chat.Set("messages", append(arr(chat.Get("messages")), message))
	return message, nil
}
func chatRunReply(message, run *Object, content *Object) *Object {
	value := New("messageId", message.Get("id"), "createdAt", message.Get("created_at"), "status", run.Get("status"), "error", run.Get("error"), "contentHash", chatRunContentHash(message.Get("content")))
	if content != nil {
		value.Set("content", content)
	}
	return value
}
func (a *autonomyRequest) chatRun() (any, error) {
	q := a.q
	if q.Has("messageId") {
		q.Set("messageId", j.Number(q.Get("messageId")))
	}
	command := str(q.Get("command"))
	if command == "project" {
		return chatRunContent(arr(q.Get("events"))), nil
	}
	if command == "reply-token" {
		return chatRunReplyToken(obj(q.Get("message"))), nil
	}
	directory, session, id := str(q.Get("directory")), str(q.Get("sessionId")), str(q.Get("runId"))
	now := j.Number(q.Get("now"))
	if !followUpFinite(now) {
		return nil, fmt.Errorf("Invalid chat run time")
	}
	if command == "recover" {
		return a.chatRunRecover(directory, num(now), arr(q.Get("liveRunIds")))
	}
	row, err := a.stateRead(directory, session)
	if err != nil {
		return nil, err
	}
	if row == nil {
		if command == "create" {
			return nil, &ChatRequestError{Status: 404, Message: "Session not found"}
		}
		if command == "finish" && q.Get("status") == "cancelled" {
			raw, failure := Read(directory, session)
			if failure != nil {
				return nil, stateStorage(failure)
			}
			if raw == nil || truth(obj(obj(obj(raw.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
				return New("status", "cancelled", "error", nil, "published", false), a.stateConfirm(directory, raw)
			}
		}
		return nil, fmt.Errorf("Conversation no longer exists")
	}
	before := obj(row.Get("chat"))
	if command == "steering" {
		// The existing message/queue receipts also recover a steer whose file
		// write succeeded just before the live-state observation was lost.
		rows, err := queueRows(before)
		if err != nil {
			return nil, stateStorage(err)
		}
		cutoff := queueCutoff(before)
		if !followUpFinite(cutoff) {
			return nil, stateStorage(fmt.Errorf("Conversation history cutoff is unreadable; recovery will retry"))
		}
		ids := map[float64]bool{}
		for _, receipt := range rows {
			if receipt.Get("run_id") == id && receipt.Get("status") == "done" && receipt.Get("error") == nil && num(receipt.Get("id")) > cutoff {
				ids[num(receipt.Get("message_id"))] = true
			}
		}
		messages := []any{}
		for _, value := range arr(before.Get("messages")) {
			message := obj(value)
			if q.Has("requestId") && message.Get("request_id") != q.Get("requestId") {
				continue
			}
			if message.Get("role") == "user" && (ids[num(message.Get("id"))] || strings.HasPrefix(str(message.Get("request_id")), liveSteerPrefix(id))) {
				messages = append(messages, New("messageId", message.Get("id"), "createdAt", message.Get("created_at"), "content", message.Get("content")))
				delete(ids, num(message.Get("id")))
			}
		}
		if !q.Has("requestId") && len(ids) > 0 {
			return nil, stateStorage(fmt.Errorf("Accepted steering message is unavailable; recovery will retry"))
		}
		return New("messages", messages), nil
	}
	chat := obj(clone(before))
	records := obj(obj(chat.Get("state")).Get("runs"))
	if raw := obj(chat.Get("state")).Get("runs"); raw != nil && records == nil {
		return nil, stateStorage(fmt.Errorf("Chat run records are unreadable; restore them before retrying"))
	}
	run := obj(records.Get(id))
	if records.Has(id) && run == nil {
		return nil, stateStorage(fmt.Errorf("Chat run record is unreadable; its saved work has been preserved"))
	}
	root := chatRunMessage(chat, "run:"+id)
	// Clearing history durably removes the reply before Core aborts execution.
	// Confirm that explicit edit without restoring a removed assistant row.
	if command == "finish" && q.Get("status") == "cancelled" && root == nil && messageByID(chat, q.Get("messageId")) == nil && obj(obj(chat.Get("metadata")).Get("meta")).Has("history_queue_cutoff") {
		if run != nil {
			if !chatRunRecordValid(run, id, session) {
				return nil, stateStorage(fmt.Errorf("Chat run record is unreadable; restore its saved identity and status"))
			}
			if run.Get("status") == "running" {
				run.Set("status", "cancelled")
				run.Set("error", nil)
				run.Set("updatedAt", now)
				return New("status", "cancelled", "error", nil, "published", false), a.stateSave(directory, row, chat)
			}
		}
		return New("status", "cancelled", "error", nil, "published", false), a.stateConfirm(directory, row)
	}
	if command == "create" {
		if run == nil {
			metadata := obj(chat.Get("metadata"))
			locked, err := a.privacyLocked(metadata, str(q.Get("userId")), directory, arr(q.Get("unlocked")))
			if err != nil {
				return nil, stateStorage(err)
			}
			if locked && q.Get("requireIdleQueue") != true {
				return nil, &ChatRequestError{Status: 423, Message: "Session is locked"}
			}
			if locked || q.Get("requireIdleQueue") == true && truth(metadata.Get("archived_at")) {
				return nil, &RunAdmissionError{}
			}
			if anchor := q.Get("newThoughtMessageId"); anchor != nil {
				if err := checkRunThought(chat, anchor, str(q.Get("userId")), id); err != nil {
					return nil, err
				}
			}
		}
		if run == nil && q.Get("requireIdleQueue") == true {
			queued, err := queueRows(chat)
			if err != nil {
				return nil, stateStorage(err)
			}
			for _, input := range queued {
				if input.Get("status") == "queued" || input.Get("status") == "running" {
					return nil, &RunAdmissionError{}
				}
			}
		}
		if run == nil && len(arr(q.Get("toolFailureIds"))) > 0 {
			allowed, err := a.toolFailureAdmission(chat)
			if err != nil {
				return nil, err
			}
			if !allowed {
				return nil, &RunAdmissionError{}
			}
		}
		if run != nil {
			if !chatRunRecordValid(run, id, session) {
				return nil, stateStorage(fmt.Errorf("Chat run record is unreadable; restore its saved identity and status"))
			}
			if run.Get("refId") != session || run.Get("status") != "running" || root == nil {
				return nil, fmt.Errorf("Chat run is already completed or its assistant linkage is unavailable")
			}
			return chatRunReply(root, run, nil), a.stateConfirm(directory, row)
		}
		if root != nil {
			return nil, stateStorage(fmt.Errorf("Chat run registration is unavailable; restore its saved run record"))
		}
		if err := deletionAdmission(a.guard, directory, session); err != nil {
			return nil, err
		}
		root, err = a.chatRunNewMessage(directory, chat, "run:"+id, num(now))
		if err != nil {
			return nil, err
		}
		sequence, failure := runStore(New("op", "next-id", "directory", directory))
		if failure != nil {
			return nil, stateStorage(failure)
		}
		run = chatRunRow(id, session, "Chat "+session, sequence, now)
		chat.Ensure("state").Ensure("runs").Set(id, run)
		obj(chat.Get("metadata")).Set("updated_at", now)
		if err = a.stateSave(directory, row, chat); err != nil {
			return nil, err
		}
		return chatRunReply(root, run, nil), nil
	}
	if run == nil {
		return nil, stateStorage(fmt.Errorf("Chat run record is unavailable; restore it before retrying"))
	}
	if !chatRunRecordValid(run, id, session) {
		return nil, stateStorage(fmt.Errorf("Chat run record is unreadable; restore its saved identity and status"))
	}
	content := chatRunContent(arr(q.Get("events")))
	message := messageByID(chat, j.Number(q.Get("messageId")))
	if root != nil && q.Has("rootMessageId") && root.Get("id") != j.Number(q.Get("rootMessageId")) {
		return nil, fmt.Errorf("Chat run assistant ownership mismatch")
	}

	if command == "fail" {
		if run.Get("status") != "running" {
			return chatRunReply(message, run, nil), nil
		}
		run.Set("status", "error")
		run.Set("error", q.Get("error"))
		run.Set("updatedAt", now)
		return chatRunReply(message, run, nil), a.stateSave(directory, row, chat)
	}
	if command == "split" && run.Get("status") == "running" {
		next := chatRunMessage(chat, "run:"+id+":after:"+string(Encode(q.Get("messageId"))))
		if next != nil {
			if next.Get("state") != "streaming" || chatRunHasContent(next) {
				return nil, fmt.Errorf("Assistant split has already advanced; retain the newer reply")
			}
			value := chatRunReply(next, run, nil)
			value.Set("published", chatRunHasContent(message))
			value.Set("readUpdated", chatRunReadPending(chat, message))
			return value, a.stateConfirm(directory, row)
		}
	}
	if message != nil && (message.Get("role") != "assistant" || message.Get("created_at") != j.Number(q.Get("messageCreatedAt")) || (message != root && !strings.HasPrefix(str(message.Get("request_id")), "run:"+id+":after:"))) {
		return nil, fmt.Errorf("Assistant row belongs to another run or has changed")
	}
	if run.Get("status") != "running" {
		if command != "finish" {
			return nil, fmt.Errorf("Chat run is already completed")
		}
		if message != nil && chatRunContentHash(message.Get("content")) != chatRunContentHash(content) {
			return nil, fmt.Errorf("Completed reply differs from this stale completion")
		}
		value := chatRunReply(message, run, nil)
		value.Set("published", message != nil)
		value.Set("readUpdated", chatRunReadPending(chat, message))
		return value, a.stateConfirm(directory, row)
	}
	if message == nil {
		return nil, fmt.Errorf("Reply destination no longer exists")
	}
	if message.Get("state") != "streaming" {
		return nil, fmt.Errorf("Assistant row has changed; retain the newer reply")
	}

	current, wanted := chatRunContentHash(message.Get("content")), chatRunContentHash(content)
	if q.Get("contentHash") != current && current != wanted && !(q.Get("contentHash") == nil && len(arr(obj(message.Get("content")).Get("parts"))) == 0) {
		return nil, fmt.Errorf("Assistant content changed; retain the newer reply")
	}
	if command == "flush" || command == "retry" {
		if current != wanted {
			message.Set("content", content)
			if err = a.stateSave(directory, row, chat); err != nil {
				return nil, err
			}
		} else if err = a.stateConfirm(directory, row); err != nil {
			return nil, err
		}
		value := chatRunReply(message, run, nil)
		if command == "retry" {
			value.Set("content", content)
		}
		return value, nil
	}
	message.Set("content", content)
	published := chatRunHasContent(message)
	if published {
		message.Set("state", "final")
		message.Set("finalized_at", now)
	} else {
		chat.Set("messages", slices.DeleteFunc(arr(chat.Get("messages")), func(value any) bool { return obj(value).Get("id") == message.Get("id") }))
	}
	obj(chat.Get("metadata")).Set("updated_at", now)
	switch command {
	case "split":
		message, err = a.chatRunNewMessage(directory, chat, "run:"+id+":after:"+string(Encode(q.Get("messageId"))), num(now))
		if err != nil {
			return nil, err
		}
	case "finish":
		if !slices.Contains([]string{"done", "error", "cancelled", "interrupted"}, str(q.Get("status"))) {
			return nil, fmt.Errorf("Invalid chat completion status")
		}
		run.Set("status", q.Get("status"))
		run.Set("error", q.Get("error"))
		run.Set("updatedAt", now)
	default:
		return nil, fmt.Errorf("Unknown chat lifecycle command")
	}
	readUpdated := chatRunReadChanges(before, chat)
	if err = a.stateSave(directory, row, chat); err != nil {
		return nil, err
	}
	value := chatRunReply(message, run, nil)
	value.Set("published", published)
	value.Set("readUpdated", readUpdated)
	return value, nil
}
func (a *autonomyRequest) chatRunRecover(directory string, now float64, live []any) (any, error) {
	if err := a.chatDirectories(directory); err != nil {
		return nil, stateStorage(err)
	}
	files := []any{}
	if a.q.Has("sessionIds") {
		for _, id := range arr(a.q.Get("sessionIds")) {
			files = append(files, New("id", id))
		}
	} else {
		var err error
		files, err = scanFiles(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
	}
	changed, diagnostics := []any{}, []any{}
	for _, value := range files {
		id := str(obj(value).Get("id"))
		if obj(value).Has("error") {
			diagnostics = append(diagnostics, New("id", id, "error", obj(value).Get("error")))
			continue
		}
		row, failure := a.stateRead(directory, id)
		if failure != nil {
			diagnostics = append(diagnostics, New("id", id, "error", failure.Error()))
			continue
		}
		if row == nil {
			continue
		}
		before := obj(row.Get("chat"))
		chat := obj(clone(before))
		state := obj(chat.Get("state"))
		records := obj(state.Get("runs"))
		if state.Get("runs") != nil && records == nil {
			diagnostics = append(diagnostics, New("id", id, "error", "Chat run records are unreadable; restore them before recovery"))
			continue
		}
		damaged := false
		for _, key := range records.Keys() {
			if !chatRunRecordValid(obj(records.Get(key)), key, id) {
				damaged = true
			}
		}
		if damaged {
			diagnostics = append(diagnostics, New("id", id, "error", "Chat run identity or status is unreadable; its saved work has been preserved"))
			continue
		}
		active := false
		for _, value := range records.Values() {
			if slices.Contains(live, obj(value).Get("id")) {
				active = true
			}
		}
		if active {
			continue
		}
		messages := []any{}
		touched, finalized := false, false
		for _, value := range arr(chat.Get("messages")) {
			message := obj(value)
			if message.Get("state") == "streaming" {
				touched = true
				if !chatRunHasContent(message) {
					continue
				}
				message.Set("state", "final")
				message.Set("finalized_at", now)
				finalized = true
			}
			messages = append(messages, message)
		}
		chat.Set("messages", messages)
		for _, value := range records.Values() {
			run := obj(value)
			if run.Get("status") == "running" {
				run.Set("status", "interrupted")
				if run.Get("error") == nil {
					run.Set("error", "Process restarted before this run finished")
				}
				run.Set("updatedAt", now)
				touched = true
			}
		}
		if !touched {
			var replay *Object
			if truth(a.q.Get("recovering")) {
				recovered, finalized, readUpdated := false, false, false
				for _, value := range records.Values() {
					record := obj(value)
					if record.Get("status") == "interrupted" && record.Get("updatedAt") == now {
						recovered = true
					}
				}
				for _, value := range messages {
					message := obj(value)
					if message.Get("state") == "final" && message.Get("finalized_at") == now {
						finalized = true
						readUpdated = readUpdated || chatRunReadPending(chat, message)
					}
				}
				if recovered || finalized {
					replay = New("id", id, "finalized", finalized, "readUpdated", readUpdated)
				}
			}
			if failure = a.stateConfirm(directory, row); failure != nil {
				diagnostics = append(diagnostics, New("id", id, "error", failure.Error()))
				continue
			}
			if replay != nil {
				changed = append(changed, replay)
			}
			continue
		}
		obj(chat.Get("metadata")).Set("updated_at", now)
		readUpdated := chatRunReadChanges(before, chat)
		if failure = a.stateSave(directory, row, chat); failure != nil {
			diagnostics = append(diagnostics, New("id", id, "error", failure.Error()))
			continue
		}
		changed = append(changed, New("id", id, "finalized", finalized, "readUpdated", readUpdated))
	}
	return New("changed", changed, "diagnostics", diagnostics), nil
}
