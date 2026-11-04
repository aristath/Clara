package conversations

import (
	"math"

	j "github.com/aristath/go-storage/jsonvalue"
)

func removeActionContext(meta *Object) {
	if jobPending(meta) && !truth(meta.Get("cancelRequested")) || meta.Get("event") != nil {
		if jobPending(meta) {
			meta.Set("cancelRequested", true)
		}
		meta.Set("revision", num(j.Number(meta.Get("revision")))+1)
		meta.Set("event", nil)
	}
}

func actionMessageMissing(chat, meta *Object) bool {
	id := j.Number(obj(meta.Get("owner")).Get("messageId"))
	return safeInt(id) && num(id) > 0 && messageByID(chat, id) == nil
}

// Apply the existing FileChatStore rules in the canonical conversation writer.
// Core keeps notification and derived in-memory cache lifetimes.
func mutationCleanup(before, chat *Object) {
	obj(obj(chat.Get("metadata")).Get("meta")).Del("related_memories")
	retained := map[string]bool{}
	for _, value := range arr(chat.Get("messages")) {
		retained[string(Encode(obj(value).Get("id")))] = true
	}
	removed := []*Object{}
	for _, value := range arr(before.Get("messages")) {
		message := obj(value)
		if !retained[string(Encode(message.Get("id")))] {
			removed = append(removed, message)
		}
	}
	cutoff, finalized := math.Inf(1), false
	for _, message := range removed {
		finalized = finalized || message.Get("state") == "final"
		cutoff = math.Min(cutoff, num(message.Get("created_at")))
		for _, id := range obj(message.Get("actions")).Keys() {
			action := obj(obj(message.Get("actions")).Get(id))
			action = obj(clone(action))
			meta := obj(action.Get("meta"))
			removeActionContext(meta)
			chat.Ensure("actions").Set(id, action)
		}
	}
	for _, value := range obj(chat.Get("actions")).Values() {
		meta := obj(obj(value).Get("meta"))
		if actionMessageMissing(chat, meta) {
			removeActionContext(meta)
		}
	}
	if finalized {
		chat.Del("note")
		state := obj(chat.Get("state"))
		state.Del("reader")
		state.Del("checkpoints")
		for _, id := range obj(state.Get("runs")).Keys() {
			if chatRunMessage(chat, "run:"+id) != nil {
				continue // A retained assistant still owns this run, even within the same timestamp second.
			}
			if num(j.Number(obj(obj(state.Get("runs")).Get(id)).Get("createdAt"))) >= cutoff {
				obj(state.Get("runs")).Del(id)
			}
		}
		for _, id := range obj(state.Get("results")).Keys() {
			if !retained[string(Encode(obj(obj(state.Get("results")).Get(id)).Get("messageId")))] {
				obj(state.Get("results")).Del(id)
			}
		}
	}
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if compact := obj(message.Get("compact")); compact != nil && compact.Get("source") != MessageContextSource(4, message.Copy().Merge(New("content", queueContent(message.Get("content"))))) {
			message.Del("compact")
		}
	}
}
