package conversations

import j "github.com/aristath/go-storage/jsonvalue"

type preparedDocumentWrite struct {
	next, persisted *Object
	text            string
	changes         []any
}

// The normal writer and retained tool preparation use identical canonical
// transformations. Preparation computes bytes and receipts without publishing.
func prepareDocumentWrite(chat, previous *Object, updateReadState, mutationPolicy bool) (*preparedDocumentWrite, error) {
	m := obj(chat.Get("metadata"))
	var revision any = float64(0)
	if previous != nil {
		revision = fallback(obj(obj(previous.Get("chat")).Get("metadata")).Get("revision"), float64(0))
		if !strictEqual(revision, fallback(m.Get("revision"), float64(0))) {
			return nil, errConversationChanged
		}
	}
	next := chat.Copy()
	nextRevision := incrementRevision(revision)
	nextMetadata := m.Copy()
	nextMetadata.Set("revision", nextRevision)
	next.Set("metadata", nextMetadata)
	beforePolicy := next
	if updateReadState || mutationPolicy {
		next = obj(clone(next))
	}
	if mutationPolicy {
		mutationCleanup(obj(previous.Get("chat")), next)
	}
	next, e := invalidateQueue(next, obj(previous.Get("chat")))
	if e != nil {
		return nil, e
	}
	next = invalidateFollowUp(next, obj(previous.Get("chat")))
	if updateReadState {
		chatRunReadChanges(obj(previous.Get("chat")), next)
	}
	text, e := Serialize(next)
	if e != nil {
		return nil, e
	}
	persisted, e := Parse(j.UTF8(text))
	if e != nil {
		return nil, e
	}

	return &preparedDocumentWrite{next: next, persisted: persisted, text: text, changes: Changes(beforePolicy, persisted)}, nil
}
