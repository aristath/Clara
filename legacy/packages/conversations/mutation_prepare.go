package conversations

// Read acknowledgements change the file revision without changing its content.
// Retain a content observation so they cannot reject an otherwise current edit.
func mutationObservation(row *Object) *Object {
	chat := obj(row.Get("chat")).Copy()
	chat.Set("metadata", obj(chat.Get("metadata")).Without("revision"))
	state := obj(chat.Get("state")).Without("read")
	if len(state.Keys()) == 0 {
		chat.Del("state")
	} else {
		chat.Set("state", state)
	}
	return New("observed", row.Get("fingerprint"), "observedContent", autonomyHash(string(Encode(chat))))
}

func mutationSourceChanged(q, row *Object) bool {
	if observed := str(q.Get("observed")); observed == "" || observed == row.Get("fingerprint") {
		return false
	}
	return str(q.Get("observedContent")) == "" || q.Get("observedContent") != mutationObservation(row).Get("observedContent")
}

// Prepare captures one mutation's existing canonical observation and queue
// boundary. The caller retains this data before asking the same owner to publish.
func (a *autonomyRequest) prepareMutation() (any, error) {
	q := obj(clone(a.q))
	q.Del("op")
	q.Del("action")
	q.Del("guard")
	command := str(q.Get("command"))
	if command == "append" && !truth(q.Get("requestId")) || command == "replace" && !truth(q.Get("intentId")) {
		id, err := jobUUID()
		if err != nil {
			return nil, err
		}
		key := "requestId"
		if command == "replace" {
			key = "intentId"
		}
		q.Set(key, "mutation:"+id)
	}
	query := func(command string) (*Object, error) {
		previous := a.q
		a.q = q.Copy()
		a.q.Set("command", command)
		defer func() { a.q = previous }()
		value, err := a.mutation()
		return obj(value), err
	}
	if command == "reaction" && str(q.Get("sessionId")) == "" {
		result, err := query("reaction-target")
		if err != nil {
			return nil, err
		}
		if result.Get("value") == nil {
			return New("result", mutationResult(false, []any{})), nil
		}
		q.Merge(obj(result.Get("value")))
	}
	if command == "replace" || command == "clear" || command == "delete" {
		q.Set("deleting", command == "delete")
		result, err := query("history-target")
		if err != nil {
			return nil, err
		}
		if result.Get("value") == nil {
			return New("result", mutationResult(false, []any{})), nil
		}
		q.Merge(obj(result.Get("value")))
	}
	if !q.Has("observed") && str(q.Get("sessionId")) != "" && (command == "append" || command == "session-update" || command == "reaction") {
		var row *Object
		var err error
		if command == "session-update" && q.Get("foreground") == true {
			row, _, err = a.privacyRead(str(q.Get("directory")), str(q.Get("sessionId")))
		} else {
			row, err = a.stateRead(str(q.Get("directory")), str(q.Get("sessionId")))
		}
		if err != nil {
			return nil, err
		}
		q.Merge(mutationObservation(row))
	}
	return New("request", q), nil
}
