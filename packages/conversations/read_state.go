package conversations

import (
	"errors"
	"math"
	"regexp"
	"strconv"

	j "github.com/aristath/go-storage/jsonvalue"
)

var readTokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var readIDPattern = regexp.MustCompile(`^[1-9][0-9]*$`)

func receiptInteger(value any) (float64, bool) {
	switch value.(type) {
	case float64, string:
	default:
		return 0, false
	}
	if text, ok := value.(string); ok && j.Trim(text) == "" {
		return 0, false
	}
	n, ok := j.Number(value).(float64)
	return n, ok && n >= 0 && n <= 9007199254740991 && n == math.Trunc(n)
}

func conversationReadState(chat *Object) (*Object, error) {
	value := obj(chat.Get("state")).Get("read")
	if value == nil {
		return New("version", 1, "throughId", 0, "pending", New()), nil
	}
	saved := obj(value)
	version, validVersion := receiptInteger(saved.Get("version"))
	through, validThrough := receiptInteger(saved.Get("throughId"))
	pending := obj(saved.Get("pending"))
	valid := saved != nil && validVersion && version == 1 && validThrough && pending != nil
	for _, key := range pending.Keys() {
		id, err := strconv.ParseUint(key, 10, 64)
		if !readIDPattern.MatchString(key) || err != nil || id > 9007199254740991 || !readTokenPattern.MatchString(str(pending.Get(key))) {
			valid = false
		}
	}
	if !valid {
		return nil, errors.New("Invalid chat read state; the saved record has been preserved")
	}
	result := obj(clone(saved))
	result.Set("version", 1)
	result.Set("throughId", through)
	return result, nil
}

// Select and acknowledge versions under the same native lock as publication.
// A stale tab cannot clear newer output or another reply it did not observe.
func (a *autonomyRequest) readState() (any, error) {
	directory, id := str(a.q.Get("directory")), str(a.q.Get("sessionId"))
	row, err := a.stateRead(directory, id)
	if err != nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	state, err := conversationReadState(chat)
	if err != nil {
		return nil, err
	}
	if a.q.Get("command") == "pending" {
		return state.Get("pending"), nil
	}
	if a.q.Get("command") != "acknowledge" {
		return nil, errors.New("Unknown read-state operation")
	}
	tokens := New()
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		tokens.Set(string(Encode(message.Get("id"))), chatRunReplyToken(message))
	}
	accepted := []any{}
	changed := false
	pending := obj(state.Get("pending"))
	for _, value := range arr(a.q.Get("receipts")) {
		receipt := obj(value)
		n, valid := receiptInteger(receipt.Get("id"))
		token := str(receipt.Get("token"))
		if !valid || n == 0 || !readTokenPattern.MatchString(token) {
			return nil, errors.New("Invalid read receipt")
		}
		key := string(Encode(n))
		if tokens.Get(key) != token {
			continue
		}
		accepted = append(accepted, New("id", n, "token", token))
		if pending.Get(key) == token {
			pending.Del(key)
			changed = true
		}
		if n > num(state.Get("throughId")) {
			state.Set("throughId", n)
			changed = true
		}
	}
	if changed {
		if row == nil {
			return nil, errors.New("Conversation " + id + " not found")
		}
		chat = obj(clone(chat))
		chat.Ensure("state").Set("read", state)
		a.changed, a.retry = true, true
		_, err = Write(directory, chat, false, "", str(row.Get("fingerprint")))
	} else if truth(a.q.Get("recovering")) {
		err = a.stateConfirm(directory, row)
	}
	return New("read", accepted, "changed", changed), stateStorage(err)
}
