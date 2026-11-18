package domains

import (
	"context"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Foreground preparation and background warming share this per-chat boundary.
// Different chats remain independent; cancelled waiters do not start retrieval.
func (h *Handler) acquireContextRecall(ctx context.Context, key string) (func(), error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		h.recallMu.Lock()
		pending := h.recallActive[key]
		if pending == nil {
			pending = make(chan struct{})
			if h.recallActive == nil {
				h.recallActive = map[string]chan struct{}{}
			}
			h.recallActive[key] = pending
			h.recallMu.Unlock()
			return func() {
				h.recallMu.Lock()
				delete(h.recallActive, key)
				close(pending)
				h.recallMu.Unlock()
			}, nil
		}
		h.recallMu.Unlock()
		select {
		case <-pending:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (h *Handler) rememberContextRecall(next contextRecall) {
	h.recallMu.Lock()
	defer h.recallMu.Unlock()
	for i, entry := range h.recalls {
		if entry.key == next.key {
			h.recalls = append(h.recalls[:i], h.recalls[i+1:]...)
			break
		}
	}
	h.recalls = append(h.recalls, next)
	if len(h.recalls) > 32 {
		h.recalls = h.recalls[1:]
	}
}

// A new human message is the only opportunity to rewrite existing evidence.
// Keep the newest surviving version in place, without moving other records.
func (cached contextRecall) beforeUserRecall(chat *j.Object) contextRecall {
	if conversations.ContextMetadata(objectValue(objectValue(chat.Get("metadata")).Get("meta"))).Get("internal") == true {
		return cached
	}
	var userMessageID float64
	order := []float64{}
	for _, value := range values(chat.Get("messages")) {
		message := objectValue(value)
		id := contextNumber(message.Get("id"))
		order = append(order, id)
		if message.Get("role") == "user" && message.Get("state") == "final" && !chatcontext.IsContinuation(chatcontext.RecallText(message)) {
			userMessageID = id
		}
	}
	if cached.userMessageID != 0 && userMessageID > cached.userMessageID {
		latest := map[string]int{}
		position := 0
		for _, id := range order {
			for _, value := range cached.memories[id] {
				latest[stringValue(objectValue(value).Get("id"))] = position
				position++
			}
		}
		position = 0
		cleaned := map[float64][]any{}
		for _, id := range order {
			for _, value := range cached.memories[id] {
				memory := objectValue(value)
				mid := stringValue(memory.Get("id"))
				if (mid == "" || latest[mid] == position) && memory.Get("retracted") != true {
					cleaned[id] = append(cleaned[id], memory.Without("update"))
				}
				position++
			}
		}
		cached.memories = cleaned
	}
	cached.userMessageID = userMessageID
	return cached
}
