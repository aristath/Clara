package conversations

import (
	"errors"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type thoughtStorageError struct{ error }

func (e *thoughtStorageError) Unwrap() error { return e.error }

func thoughtStorage(err error) error {
	if err == nil {
		return nil
	}
	return &thoughtStorageError{err}
}

func thoughtMetadata(meta *Object) bool {
	system := obj(meta.Get("system"))
	return system.Get("kind") == "inner_thought" && system.Get("ownerUserId") == "clara"
}

func thoughtBound(row, source *Object) bool {
	meta := obj(obj(row.Get("chat")).Get("metadata"))
	if !thoughtMetadata(obj(meta.Get("meta"))) {
		return false
	}
	bound := obj(obj(obj(meta.Get("meta")).Get("innerThought")).Get("source"))
	for _, key := range []string{"userId", "sessionId", "callId", "promptHash"} {
		if !strictEqual(bound.Get(key), source.Get(key)) {
			return false
		}
	}
	return thoughtNumber(bound.Get("messageId")) == thoughtNumber(source.Get("messageId"))
}

func thoughtNumber(value any) float64 {
	n := num(j.Number(value))
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return 0
	}
	return n
}

func (a *autonomyRequest) thoughtRead(directory, id string) (*Object, error) {
	if !idPattern.MatchString(id) {
		return nil, errors.New("Invalid conversation ID")
	}
	if err := a.directory(directory); err != nil {
		return nil, thoughtStorage(err)
	}
	row, err := Read(directory, id)
	if err == nil && truth(obj(obj(obj(row.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
		return nil, nil
	}
	return row, thoughtStorage(err)
}

// Only Core's live content supplements streaming messages; canonical metadata,
// identities and finalized messages always come from the conversation owner.
func thoughtView(row, live *Object) (*Object, error) {
	chat := obj(row.Get("chat"))
	if len(arr(live.Get("messages"))) == 0 {
		return chat, nil
	}
	if !strictEqual(row.Get("fingerprint"), live.Get("fingerprint")) {
		return nil, thoughtStorage(errConversationChanged)
	}
	messages := append([]any{}, arr(chat.Get("messages"))...)
	for index, value := range messages {
		message := obj(value)
		if message.Get("state") != "streaming" {
			continue
		}
		for _, partial := range arr(live.Get("messages")) {
			if strictEqual(message.Get("id"), obj(partial).Get("id")) {
				messages[index] = message.Copy().Merge(New("content", obj(partial).Get("content")))
				break
			}
		}
	}
	return chat.Copy().Merge(New("messages", messages)), nil
}

func thoughtPrompt(chat, source *Object) any {
	if chat == nil || obj(chat.Get("metadata")).Get("archived_at") != nil {
		return nil
	}
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if num(message.Get("id")) != thoughtNumber(source.Get("messageId")) {
			continue
		}
		for _, item := range arr(obj(message.Get("content")).Get("parts")) {
			part := obj(item)
			if part.Get("type") != "tool_call" || part.Get("id") != source.Get("callId") {
				continue
			}
			args := part.Get("args")
			if text, ok := args.(string); ok {
				args, _ = Decode([]byte(text))
			}
			content := obj(args).Get("content")
			// Match the existing tool boundary's unambiguous string coercions.
			switch value := content.(type) {
			case bool:
				content = j.String(value)
			case float64:
				if !math.IsNaN(value) && !math.IsInf(value, 0) {
					content = j.String(value)
				}
			}
			if part.Get("name") == "inner_thought_start" && isString(content) && autonomyHash(str(content)) == source.Get("promptHash") {
				return content
			}
			return nil
		}
	}
	return nil
}

func (a *autonomyRequest) thoughtSource(directory string, source, live *Object) (*Object, any, error) {
	row, err := a.thoughtRead(directory, str(source.Get("sessionId")))
	if err != nil {
		return nil, nil, err
	}
	if row == nil {
		// A missing transcript in a healthy directory is a removed source. A
		// missing storage directory cannot authorize archiving accepted work.
		_, err = storage.SnapshotDirectory(directory)
		return nil, nil, thoughtStorage(err)
	}
	view, err := thoughtView(row, live)
	if err != nil {
		return nil, nil, err
	}
	return row, thoughtPrompt(view, source), nil
}

func (a *autonomyRequest) thoughtSave(directory string, row, chat *Object) error {
	if err := a.directory(directory); err != nil {
		return thoughtStorage(err)
	}
	obj(obj(chat.Get("metadata")).Get("meta")).Del("related_memories")
	a.changed, a.retry = true, true
	_, err := Write(directory, chat, row == nil, "", str(row.Get("fingerprint")))
	if err == nil {
		err = a.directory(directory)
	}
	return thoughtStorage(err)
}

func (a *autonomyRequest) thoughtConfirm(directory string, row *Object) error {
	if row == nil {
		return nil
	}
	if err := a.directory(directory); err != nil {
		return thoughtStorage(err)
	}
	metadata := obj(obj(row.Get("chat")).Get("metadata"))
	err := ConfirmPublication(directory, str(metadata.Get("id")))
	if err == nil {
		err = Place(directory, metadata)
	}
	return thoughtStorage(err)
}

func (a *autonomyRequest) thoughtUpdate(directory string, row, patch *Object, unset []any) error {
	if row == nil {
		return nil
	}
	chat := obj(clone(row.Get("chat")))
	meta := obj(chat.Get("metadata"))
	state := obj(obj(meta.Get("meta")).Get("innerThought"))
	if state == nil {
		return errors.New("Private thought state is unavailable; its conversation was preserved")
	}
	state.Merge(patch)
	for _, key := range unset {
		state.Del(str(key))
	}
	switch state.Get("status") {
	case "returned", "terminated", "source_missing":
		meta.Set("archived_at", math.Floor(num(a.q.Get("now"))/1000)*1000)
	}
	meta.Set("updated_at", math.Floor(num(a.q.Get("now"))/1000)*1000)
	if j.DeepEqual(meta, obj(obj(row.Get("chat")).Get("metadata"))) {
		return a.thoughtConfirm(directory, row)
	}
	return a.thoughtSave(directory, row, chat)
}

func (a *autonomyRequest) thoughtAppend(directory string, row *Object, prompt string) error {
	chat := obj(clone(row.Get("chat")))
	if len(arr(chat.Get("messages"))) != 0 {
		return a.thoughtConfirm(directory, row)
	}
	id, err := runStore(New("op", "next-id", "directory", directory))
	if err != nil {
		return thoughtStorage(err)
	}
	now := a.q.Get("now")
	chat.Set("messages", []any{New("id", id, "session_id", obj(chat.Get("metadata")).Get("id"), "role", "user", "content", New("version", float64(1), "parts", []any{New("type", "text", "text", prompt)}), "created_at", now, "state", "final", "finalized_at", now)})
	obj(chat.Get("metadata")).Set("updated_at", now)
	return a.thoughtSave(directory, row, chat)
}

func (a *autonomyRequest) thoughtStart() (any, error) {
	directory, sourceDirectory := str(a.q.Get("directory")), str(a.q.Get("sourceDirectory"))
	if str(a.q.Get("sessionId")) == "" || thoughtNumber(a.q.Get("messageId")) == 0 || str(a.q.Get("invocationId")) == "" {
		return nil, errors.New("Private thoughts require a foreground conversation and the runtime identity of their source response.")
	}
	source := New("userId", a.q.Get("userId"), "sessionId", a.q.Get("sessionId"), "messageId", thoughtNumber(a.q.Get("messageId")), "callId", a.q.Get("invocationId"), "promptHash", autonomyHash(str(a.q.Get("content"))))
	invocation := str(a.q.Get("invocationId"))
	source.Set("callId", invocation[strings.LastIndex(invocation, ":")+1:])
	id := "inner_" + autonomyHash(str(source.Get("userId")) + ":" + invocation)[:40]
	if a.q.Get("recovering") == true {
		accepted, err := a.thoughtRead(directory, id)
		if err != nil {
			return nil, err
		}
		if accepted != nil {
			if !thoughtBound(accepted, source) {
				return nil, errors.New("Private thought invocation belongs to a different source; the existing conversation was preserved")
			}
			if a.q.Get("command") == "prepare-start" {
				return nil, a.thoughtConfirm(directory, accepted)
			}
			return id, a.thoughtAppend(directory, accepted, str(a.q.Get("content")))
		}
	}
	row, err := a.thoughtRead(sourceDirectory, str(source.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	if row == nil {
		if _, err = storage.SnapshotDirectory(sourceDirectory); err != nil {
			return nil, thoughtStorage(err)
		}
	}
	meta := obj(obj(row.Get("chat")).Get("metadata"))
	definition := obj(meta.Get("meta"))
	if row == nil || truth(definition.Get("deleted")) || thoughtMetadata(definition) || worker(definition) || parseAutonomyMetadata(string(Encode(definition))) != nil || !truth(source.Get("messageId")) || invocation == "" {
		return nil, errors.New("Private thoughts require a foreground conversation and the runtime identity of their source response.")
	}
	view, err := thoughtView(row, obj(a.q.Get("live")))
	if err != nil {
		return nil, err
	}
	if thoughtPrompt(view, source) == nil {
		return nil, errors.New("The originating action is no longer present in this chat.")
	}
	if a.q.Get("command") == "prepare-start" {
		if err = a.directory(directory); err != nil {
			return nil, thoughtStorage(err)
		}
		if err = storage.MkdirAllDurable(directory, 0700, (*os.File).Sync); err != nil {
			return nil, thoughtStorage(err)
		}
		return nil, thoughtStorage(a.directory(directory))
	}
	private, err := a.thoughtRead(directory, id)
	if err != nil {
		return nil, err
	}
	if private == nil {
		now := a.q.Get("now")
		metadata := New("format", float64(2), "id", id, "name", "Private thought", "name_source", "manual", "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", New("system", New("kind", "inner_thought", "ownerUserId", "clara"), "innerThought", New("source", source, "status", "active")))
		if err = a.thoughtSave(directory, nil, New("metadata", metadata, "messages", []any{})); err != nil {
			return nil, err
		}
		private, err = a.thoughtRead(directory, id)
		if err != nil {
			return nil, err
		}
	} else {
		if !thoughtBound(private, source) {
			return nil, errors.New("Private thought invocation belongs to a different source; the existing conversation was preserved")
		}
	}
	if err = a.thoughtAppend(directory, private, str(a.q.Get("content"))); err != nil {
		return nil, err
	}
	return id, nil
}

func (a *autonomyRequest) thought() (any, error) {
	command, directory, id := str(a.q.Get("command")), str(a.q.Get("directory")), str(a.q.Get("id"))
	if command == "start" || command == "prepare-start" {
		return a.thoughtStart()
	}
	if command == "source" {
		_, prompt, err := a.thoughtSource(directory, obj(a.q.Get("source")), obj(a.q.Get("live")))
		return prompt, err
	}
	if command == "list" || command == "candidates" {
		if err := a.directory(directory); err != nil {
			return nil, thoughtStorage(err)
		}
		// Each canonical read rejects its own damaged or ambiguous identity;
		// unrelated private sessions can still be scheduled.
		files, err := scanFiles(directory)
		if err != nil {
			return nil, thoughtStorage(err)
		}
		rows := []*Object{}
		for _, file := range files {
			row, e := a.thoughtRead(directory, str(obj(file).Get("id")))
			if e != nil {
				fmt.Fprintf(os.Stderr, "Private thought %s deferred; its conversation was preserved: %v\n", str(obj(file).Get("id")), e)
				continue
			}
			if row == nil {
				continue
			}
			metadata := obj(obj(row.Get("chat")).Get("metadata"))
			if metadata.Get("archived_at") != nil || !thoughtMetadata(obj(metadata.Get("meta"))) {
				continue
			}
			state := obj(obj(metadata.Get("meta")).Get("innerThought"))
			if state == nil || command == "candidates" && state.Get("status") != "active" {
				continue
			}
			rows = append(rows, New("id", metadata.Get("id"), "state", state, "updated_at", metadata.Get("updated_at")))
		}
		if command == "candidates" {
			sort.SliceStable(rows, func(i, j int) bool { return num(rows[i].Get("updated_at")) < num(rows[j].Get("updated_at")) })
		}
		out := []any{}
		for _, row := range rows {
			if command == "list" {
				state := obj(row.Get("state"))
				entry := New("id", row.Get("id"))
				if state.Has("status") {
					entry.Set("status", state.Get("status"))
				}
				if state.Has("pauseReason") {
					entry.Set("reason", state.Get("pauseReason"))
				}
				out = append(out, entry)
			} else {
				out = append(out, row.Get("id"))
			}
		}
		return out, nil
	}
	row, err := a.thoughtRead(directory, id)
	if err != nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	metadata := obj(chat.Get("metadata"))
	state := obj(obj(metadata.Get("meta")).Get("innerThought"))
	if !thoughtMetadata(obj(metadata.Get("meta"))) {
		state = nil
	}
	switch command {
	case "state":
		return state, nil
	case "completion":
		if state == nil {
			return nil, nil
		}
	case "update":
		return nil, a.thoughtUpdate(directory, row, obj(a.q.Get("patch")), arr(a.q.Get("unset")))
	case "observations":
		out := []any{}
		if row == nil {
			return out, nil
		}
		for _, value := range arr(obj(metadata.Get("meta")).Get("innerContributions")) {
			entry := obj(value)
			_, prompt, e := a.thoughtSource(directory, obj(entry.Get("source")), obj(a.q.Get("live")))
			if e != nil {
				return nil, e
			}
			if prompt == nil {
				continue
			}
			for _, message := range arr(chat.Get("messages")) {
				if strictEqual(obj(message).Get("id"), entry.Get("anchorId")) {
					out = append(out, New("id", entry.Get("id"), "text", entry.Get("text"), "anchorId", entry.Get("anchorId")))
					break
				}
			}
		}
		return out, nil
	}
	if state == nil {
		if command == "resume" {
			return nil, errors.New("Only a technically paused thought can be resumed.")
		}
		return nil, errors.New("Returning a reflection is available only inside a thought-specific private session.")
	}
	source := obj(state.Get("source"))
	sourceDirectory := str(a.q.Get("sourceDirectory"))
	if a.q.Has("observedSource") && !j.DeepEqual(source, a.q.Get("observedSource")) {
		return nil, thoughtStorage(errConversationChanged)
	}
	switch command {
	case "terminate":
		if state.Get("status") == "active" {
			err = a.thoughtUpdate(directory, row, New("status", "terminated"), nil)
		} else {
			err = a.thoughtConfirm(directory, row)
		}
		return nil, err
	case "completion":
		if state.Get("status") != "active" || state.Get("lastRunId") != a.q.Get("runId") {
			return nil, a.thoughtConfirm(directory, row)
		}
		previous := obj(a.q.Get("previous"))
		// A replay must preserve counters reset by a later resume.
		if thoughtNumber(state.Get("failures")) != thoughtNumber(previous.Get("failures")) ||
			thoughtNumber(state.Get("repetitions")) != thoughtNumber(previous.Get("repetitions")) ||
			!j.DeepEqual(state.Get("lastOutputHash"), previous.Get("lastOutputHash")) {
			return nil, a.thoughtConfirm(directory, row)
		}
		failures := float64(0)
		if a.q.Get("status") != "done" {
			failures = thoughtNumber(previous.Get("failures")) + 1
		}
		text := j.Trim(str(a.q.Get("text")))
		hash, repeats := autonomyHash(text), float64(0)
		if !truth(a.q.Get("hasTools")) && (text == "" || hash == previous.Get("lastOutputHash")) {
			repeats = thoughtNumber(previous.Get("repetitions")) + 1
		}
		patch := New("failures", failures, "repetitions", repeats, "lastOutputHash", hash)
		if failures >= 3 || repeats >= 3 {
			reason := "Repeated identical or empty generations"
			if failures >= 3 {
				reason = "Repeated execution failures"
			}
			patch.Set("status", "paused")
			patch.Set("pauseReason", reason)
		}
		return nil, a.thoughtUpdate(directory, row, patch, nil)
	case "return":
		if state.Get("status") == "returned" {
			return nil, a.thoughtConfirm(directory, row)
		}
		origin, e := a.thoughtRead(sourceDirectory, str(source.Get("sessionId")))
		if e != nil {
			return nil, e
		}
		// A published contribution is already accepted, even if the source was
		// subsequently edited before the private archive could be acknowledged.
		for _, value := range arr(obj(obj(obj(origin.Get("chat")).Get("metadata")).Get("meta")).Get("innerContributions")) {
			if obj(value).Get("id") == id {
				if err = a.thoughtConfirm(sourceDirectory, origin); err != nil {
					return nil, err
				}
				return nil, a.thoughtUpdate(directory, row, New("status", "returned"), nil)
			}
		}
		if state.Get("status") != "active" {
			return nil, errors.New("This thought session is no longer active.")
		}
		_, prompt, e := a.thoughtSource(sourceDirectory, source, obj(a.q.Get("live")))
		if e != nil {
			return nil, e
		}
		if prompt == nil {
			if e = a.thoughtUpdate(directory, row, New("status", "source_missing"), nil); e != nil {
				return nil, e
			}
			a.retry = false
			return nil, errors.New("The source conversation or originating action was removed. This private session was archived; nothing was sent elsewhere.")
		}
		updated := obj(clone(origin.Get("chat")))
		entries := arr(obj(obj(updated.Get("metadata")).Get("meta")).Get("innerContributions"))
		anchor := source.Get("messageId")
		messages := arr(updated.Get("messages"))
		if len(messages) > 0 {
			anchor = obj(messages[len(messages)-1]).Get("id")
		}
		obj(obj(updated.Get("metadata")).Get("meta")).Set("innerContributions", append(entries, New("id", id, "source", source, "anchorId", anchor, "text", a.q.Get("text"), "createdAt", a.q.Get("now"))))
		if err = a.thoughtSave(sourceDirectory, origin, updated); err != nil {
			return nil, err
		}
		return nil, a.thoughtUpdate(directory, row, New("status", "returned"), nil)
	case "resume", "prepare", "source-context":
		if command == "resume" && a.q.Get("recovering") == true && (state.Get("status") != "paused" || !strictEqual(state.Get("lastRunId"), a.q.Get("observedRunId"))) {
			return nil, a.thoughtConfirm(directory, row)
		}
		if command == "resume" && state.Get("status") != "paused" {
			return nil, errors.New("Only a technically paused thought can be resumed.")
		}
		origin, prompt, e := a.thoughtSource(sourceDirectory, source, obj(a.q.Get("live")))
		if e != nil {
			return nil, e
		}
		if prompt == nil {
			if command == "source-context" {
				return nil, errors.New("Source context is no longer available.")
			}
			if e = a.thoughtUpdate(directory, row, New("status", "source_missing"), nil); e != nil {
				return nil, e
			}
			if command == "resume" {
				a.retry = false
				return nil, errors.New("Source no longer available; thought archived.")
			}
			return nil, nil
		}
		if command == "resume" {
			return nil, a.thoughtUpdate(directory, row, New("status", "active", "repetitions", float64(0), "failures", float64(0)), []any{"pauseReason"})
		}
		if command == "source-context" {
			view, e := thoughtView(origin, obj(a.q.Get("live")))
			if e != nil {
				return nil, e
			}
			messages := arr(view.Get("messages"))
			for i, value := range messages {
				if num(obj(value).Get("id")) != thoughtNumber(source.Get("messageId")) {
					continue
				}
				texts := []string{}
				for _, item := range messages[max(0, i-2) : i+1] {
					m := obj(item)
					texts = append(texts, str(m.Get("role"))+": "+SearchableText(obj(m.Get("content")), false, str(m.Get("role"))))
				}
				return strings.Join(texts, "\n\n"), nil
			}
			return nil, errors.New("Source context is no longer available.")
		}
		if state.Get("status") != "active" {
			return nil, nil
		}
		if err = a.thoughtAppend(directory, row, str(prompt)); err != nil {
			return nil, err
		}
		row, err = a.thoughtRead(directory, id)
		if err != nil {
			return nil, err
		}
		messages, previous := []any{}, any(nil)
		for _, value := range arr(obj(row.Get("chat")).Get("messages")) {
			m := obj(value)
			if m.Get("state") != "final" {
				continue
			}
			messages = append(messages, New("id", m.Get("id"), "role", m.Get("role"), "content", m.Get("content")))
			if m.Get("role") == "assistant" {
				previous = m.Get("id")
			}
		}
		result := New("messages", messages, "previous", state)
		if previous != nil {
			result.Set("newThoughtMessageId", previous)
		}
		return result, nil
	}
	return nil, errors.New("Unknown private thought operation")
}
