package conversations

import (
	"fmt"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (a *autonomyRequest) mutationMetadata(directory string, row, chat *Object) (any, error) {
	q, changes := a.q, obj(a.q.Get("changes"))
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	if parseAutonomyMetadata(string(Encode(meta))) != nil {
		return mutationResult(nil, []any{}), nil
	}
	if q.Get("foreground") == true {
		guarded := false
		for _, key := range []string{"name", "listening_mode", "advanced_tools_enabled", "reasoning_effort", "chat_brain"} {
			guarded = guarded || changes.Has(key)
		}
		if guarded {
			locked, err := a.privacyLocked(metadata, str(q.Get("userId")), directory, arr(q.Get("unlocked")))
			if err != nil {
				return nil, err
			}
			if locked {
				return nil, fmt.Errorf("Session is locked")
			}
		}
	}
	if truth(changes.Get("listening_mode")) && changes.Get("listening_mode") != "disabled" && (changes.Get("archived") == true || truth(metadata.Get("archived_at")) && changes.Get("archived") != false) {
		return nil, fmt.Errorf("Unarchive this chat before enabling listening")
	}
	now := j.Number(q.Get("now"))
	if !followUpFinite(now) {
		return nil, fmt.Errorf("Invalid conversation time")
	}
	if changes.Has("name") {
		name := j.Trim(str(changes.Get("name")))
		source := "manual"
		if name == "" {
			if first := firstUserMessage(chat); first != nil {
				name, source = fallbackChatTitle(displayChatContent(first.Get("content"))), "fallback"
			} else {
				name, source = emptyChatTitle, "pending"
			}
		}
		metadata.Set("name", name)
		metadata.Set("name_source", source)
	}
	if changes.Has("agent_id") {
		metadata.Set("agent_id", changes.Get("agent_id"))
	}
	if changes.Has("archived") {
		var archived any
		if truth(changes.Get("archived")) {
			archived = float64(int64(num(now)/1000) * 1000)
		}
		metadata.Set("archived_at", archived)
	}
	for _, key := range []string{"listening_mode", "advanced_tools_enabled", "reasoning_effort", "chat_brain"} {
		if changes.Has(key) {
			meta.Set(key, changes.Get(key))
		}
	}
	if changes.Get("archived") == true {
		meta.Set("listening_mode", "disabled")
	}
	if mutationSourceChanged(q, row) {
		before := obj(obj(row.Get("chat")).Get("metadata"))
		if !truth(q.Get("recovering")) || !j.DeepEqual(before.Without("updated_at"), metadata.Without("updated_at")) {
			return nil, errConversationChanged
		}
		return mutationResult(true, []any{metadata.Get("id")}), a.stateConfirm(directory, row)
	}
	changed := []any{}
	if mode := changes.Get("listening_mode"); truth(mode) && mode != "disabled" {
		files, err := scanFiles(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
		// Release other listeners before selecting this chat. A failed transfer
		// retries forward; it never rolls old snapshots over newer conversations.
		for _, value := range files {
			id := str(obj(value).Get("id"))
			if id == metadata.Get("id") {
				continue
			}
			other, err := a.stateRead(directory, id)
			if err != nil {
				// Broken history need not block focus when its readable metadata
				// proves it is not a listener. Never rewrite that damaged history.
				metadata, failure := runStore(New("op", "read-metadata", "directory", directory, "id", id))
				if failure == nil && obj(metadata).Get("id") == id && !slices.Contains([]string{"wake", "always-on"}, str(obj(obj(metadata).Get("meta")).Get("listening_mode"))) {
					continue
				}
				return nil, err
			}
			if other == nil {
				continue
			}
			otherMeta := obj(obj(other.Get("chat")).Get("metadata"))
			if !slices.Contains([]string{"wake", "always-on"}, str(obj(otherMeta.Get("meta")).Get("listening_mode"))) {
				continue
			}
			next := obj(clone(other.Get("chat")))
			otherMeta = obj(next.Get("metadata"))
			obj(otherMeta.Get("meta")).Set("listening_mode", "disabled")
			otherMeta.Set("updated_at", now)
			if err := a.mutationSave(directory, other, next); err != nil {
				return nil, err
			}
			changed = append(changed, id)
		}
	}
	metadata.Set("updated_at", now)
	if err := a.mutationSave(directory, row, chat); err != nil {
		return nil, err
	}
	return mutationResult(true, append(changed, metadata.Get("id"))), nil
}
