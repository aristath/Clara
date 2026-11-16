package conversations

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"path/filepath"
	"regexp"
)

var followUpHashPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

func followUpFinite(v any) bool { return isNumber(v) && !math.IsNaN(num(v)) && !math.IsInf(num(v), 0) }
func followUpSeconds(v any) float64 {
	// Follow-up delays have no arbitrary upper bound; negative values use default.
	if text, ok := v.(string); ok {
		if !decimalNumber.MatchString(j.Trim(text)) {
			return 30
		}
		v = jsNumber(text)
	}
	if !followUpFinite(v) || num(v) < 0 {
		return 30
	}
	return num(v)
}
func followUpValue(chat *Object) (*Object, error) {
	value := obj(chat.Get("state")).Get("followUp")
	if value == nil {
		return nil, nil
	}
	row := obj(value)
	valid := row != nil && row.Get("sessionId") == obj(chat.Get("metadata")).Get("id") &&
		isString(row.Get("sourceRunId")) && safeInt(row.Get("sourceMessageId")) &&
		followUpFinite(row.Get("startedAt")) && safeInt(row.Get("lastUserId"))
	requests, ok := row.Get("requests").([]any)
	valid = valid && ok && len(requests) > 0
	for _, v := range requests {
		r := obj(v)
		valid = valid && isString(r.Get("id")) && followUpFinite(r.Get("seconds")) && num(r.Get("seconds")) >= 0
	}
	valid = valid && row.Has("dueAt") &&
		(row.Get("dueAt") == nil || (followUpFinite(row.Get("dueAt")) && num(row.Get("dueAt")) >= 0)) &&
		row.Has("sourceHash") && (row.Get("sourceHash") == nil ||
		(isString(row.Get("sourceHash")) && followUpHashPattern.MatchString(str(row.Get("sourceHash")))))
	status := str(row.Get("status"))
	valid = valid && (status == "pending" || status == "claimed" || status == "finished" || status == "cancelled") && (status != "claimed" || isString(row.Get("runId")))
	if !valid {
		return nil, errors.New("Follow-up record is unreadable; it has not been replaced")
	}
	return row, nil
}
func followUpHash(message *Object) string {
	text := []any{}
	for _, v := range arr(obj(message.Get("content")).Get("parts")) {
		if obj(v).Get("type") == "text" {
			text = append(text, v)
		}
	}
	return autonomyHash(string(Encode(text)))
}

// Every writer applies invalidation to the same canonical document. Damaged
// follow-up state stays intact while unrelated conversation edits remain usable.
func invalidateFollowUp(chat, previous *Object) *Object {
	row, err := followUpValue(chat)
	cleared := row == nil && err == nil
	if cleared {
		row, err = followUpValue(previous)
	}
	if err != nil || row == nil || (row.Get("status") != "pending" && row.Get("status") != "claimed") {
		return chat
	}
	prior, _ := followUpValue(previous)
	// A restored snapshot cannot revive the same cancelled invocation.
	if prior.Get("status") == "cancelled" && prior.Get("sourceRunId") == row.Get("sourceRunId") && prior.Get("sourceMessageId") == row.Get("sourceMessageId") {
		before, after := arr(prior.Get("requests")), arr(row.Get("requests"))
		if obj(before[len(before)-1]).Get("id") == obj(after[len(after)-1]).Get("id") {
			return withFollowUp(chat, prior)
		}
	}
	metadata := obj(chat.Get("metadata"))
	source := messageByID(chat, row.Get("sourceMessageId"))
	old := messageByID(previous, row.Get("sourceMessageId"))
	pendingInput, _ := pendingChatInput(chat, num(row.Get("lastUserId")))
	cancelled := cleared || pendingInput || metadata.Get("archived_at") != nil ||
		truth(obj(metadata.Get("meta")).Get("system")) || source == nil || source.Get("role") != "assistant" ||
		(row.Get("sourceHash") != nil && row.Get("sourceHash") != followUpHash(source)) ||
		(old.Get("state") == "final" && followUpHash(old) != followUpHash(source))
	for _, v := range arr(chat.Get("messages")) {
		m := obj(v)
		cancelled = cancelled || (m.Get("role") == "user" && num(m.Get("id")) > num(row.Get("lastUserId")))
	}
	if !cancelled {
		return chat
	}
	cancelledRow := row.Copy()
	cancelledRow.Set("status", "cancelled")
	return withFollowUp(chat, cancelledRow)
}
func followUpAvailable(chat *Object, locked bool) bool {
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	internal := parseAutonomyMetadata(string(Encode(meta))) != nil || worker(meta) || thoughtMetadata(meta)
	return chat != nil && !locked && metadata.Get("archived_at") == nil && !truth(meta.Get("deleted")) && !internal
}
func withFollowUp(chat, row *Object) *Object {
	next := chat.Copy()
	state := obj(chat.Get("state")).Copy()
	if state == nil {
		state = New()
	}
	state.Set("followUp", row)
	next.Set("state", state)
	return next
}
func followUpSave(root string, document, row *Object) error {
	chat := withFollowUp(obj(document.Get("chat")), row)
	_, err := Write(root, chat, false, "", str(document.Get("fingerprint")))
	return err
}
func (a *autonomyRequest) followUp() (any, error) {
	command := str(a.q.Get("command"))
	if command == "seconds" {
		return followUpSeconds(a.q.Get("value")), nil
	}
	if command == "hash" {
		return followUpHash(obj(a.q.Get("message"))), nil
	}
	root, err := filepath.Abs(str(a.q.Get("directory")))
	if err != nil {
		return nil, err
	}
	for _, dir := range []string{root, filepath.Join(root, "archived"), filepath.Join(root, "workers")} {
		if err = a.directory(dir); err != nil {
			return nil, err
		}
	}
	if command == "pending" {
		return a.followUpPending(root)
	}
	id := str(a.q.Get("id"))
	document, err := a.stateRead(root, id)
	if err != nil {
		return nil, err
	}
	chat := obj(document.Get("chat"))
	if (a.deletedConversation(root, id) != "" || truth(obj(obj(chat.Get("metadata")).Get("meta")).Get("deleted"))) && (command == "read" || command == "cancel") {
		// A durable deletion is authoritative absence of a runnable choice.
		// Retained observations must not revive its cancelled follow-up.
		a.guard.Ensure("followUps").Del(root + "\x00" + id)
		return nil, nil
	}
	if command == "available" {
		return followUpAvailable(chat, truth(a.q.Get("locked"))), nil
	}
	run := obj(a.q.Get("run"))
	if command == "request" {
		locked := truth(a.q.Get("locked"))
		if str(a.q.Get("userId")) != "" && !a.q.Has("locked") {
			locked, err = a.privacyLocked(obj(chat.Get("metadata")), str(a.q.Get("userId")), root, arr(a.q.Get("unlocked")))
			if err != nil {
				return nil, err
			}
		}
		if !followUpAvailable(chat, locked) {
			return nil, errors.New("Follow-ups are available only in normal, unlocked foreground chats")
		}
		if run.Get("status") != "running" || truth(run.Get("aborted")) || run.Get("assistantMessageId") != a.q.Get("messageId") {
			return nil, errors.New("A follow-up requires its current response and active run")
		}
	}
	row, err := followUpValue(chat)
	if err != nil {
		return nil, err
	}
	known := a.guard.Ensure("followUps")
	key := root + "\x00" + id
	if row == nil && truth(known.Get(key)) {
		return nil, errors.New("Follow-up conversation is unavailable; restore it before resuming")
	}
	remember := func(row *Object) {
		if row != nil && (row.Get("status") == "pending" || row.Get("status") == "claimed") {
			known.Set(key, true)
		} else {
			known.Del(key)
		}
	}
	remember(row)
	switch command {
	case "read":
		return row, nil
	case "cancel":
		if row == nil || (row.Get("status") != "pending" && row.Get("status") != "claimed") {
			if chat == nil {
				return nil, nil
			}
			return nil, ConfirmPublication(root, id)
		}
		row = row.Copy()
		row.Set("status", "cancelled")
		a.retry = true
		err = followUpSave(root, document, row)
		if err == nil {
			remember(row)
		}
		return nil, err
	case "request":
		requests := []any{}
		if row.Get("sourceRunId") == run.Get("id") {
			requests = arr(row.Get("requests"))
			for _, v := range requests {
				if obj(v).Get("id") == a.q.Get("invocationId") {
					return obj(v).Get("seconds"), ConfirmPublication(root, id)
				}
			}
		}
		seconds := followUpSeconds(a.q.Get("seconds"))
		last := float64(0)
		for _, v := range arr(chat.Get("messages")) {
			m := obj(v)
			if m.Get("role") == "user" && m.Get("state") == "final" && num(m.Get("id")) < num(a.q.Get("messageId")) {
				last = num(m.Get("id"))
			}
		}
		row = New("sessionId", id, "sourceRunId", run.Get("id"), "sourceMessageId", a.q.Get("messageId"), "startedAt", run.Get("createdAt"), "lastUserId", last, "requests", append(requests, New("id", a.q.Get("invocationId"), "seconds", seconds)), "dueAt", nil, "sourceHash", nil, "status", "pending")
		a.retry = true
		err = followUpSave(root, document, row)
		if err == nil {
			remember(row)
		}
		return seconds, err
	}
	return nil, errors.New("Unknown follow-up operation")
}

type followUpIndexEntry struct {
	fingerprint string
	pending     bool
}

var followUpIndex = map[string]followUpIndexEntry{}

func (a *autonomyRequest) followUpPending(root string) (any, error) {
	files, err := scanFiles(root)
	if err != nil {
		return nil, err
	}
	ids := []any{}
	diagnostics := []any{}
	present := map[string]bool{}
	known := a.guard.Ensure("followUps")
	for _, v := range files {
		file := obj(v)
		id, path := str(file.Get("id")), str(file.Get("path"))
		key := root + "\x00" + id
		present[key] = true
		if file.Has("error") {
			diagnostics = append(diagnostics, New("id", id, "error", file.Get("error")))
			continue
		}
		fingerprint, err := Fingerprint(path)
		if err == nil {
			if saved, ok := followUpIndex[key]; ok && saved.fingerprint == fingerprint && !saved.pending {
				continue
			}
		}
		var value *Object
		if err == nil {
			var document *Object
			document, err = Read(root, id)
			if err == nil && document == nil {
				err = errors.New("Follow-up conversation is unavailable; recovery will retry")
			}
			if err == nil {
				value, err = followUpValue(obj(document.Get("chat")))
				if err == nil && value == nil && truth(known.Get(key)) {
					err = errors.New("Follow-up record is unavailable; restore it before resuming")
				}
			}
		}
		if err != nil {
			diagnostics = append(diagnostics, New("id", id, "error", err.Error()))
			continue
		}
		pending := value.Get("status") == "pending" || value.Get("status") == "claimed"
		followUpIndex[key] = followUpIndexEntry{fingerprint, pending}
		if pending {
			known.Set(key, true)
			ids = append(ids, id)
		} else {
			known.Del(key)
		}
	}
	for key := range followUpIndex {
		if len(key) > len(root) && key[:len(root)+1] == root+"\x00" && !present[key] {
			delete(followUpIndex, key)
		}
	}
	for _, key := range known.Keys() {
		if len(key) > len(root) && key[:len(root)+1] == root+"\x00" && !present[key] {
			diagnostics = append(diagnostics, New("id", key[len(root)+1:], "error", "Follow-up conversation is unavailable; restore it before resuming"))
		}
	}
	return New("ids", ids, "errors", diagnostics), nil
}
