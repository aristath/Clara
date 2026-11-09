package domains

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Recall is disposable context, never a second memory store. The cache only
// supplies clearly labelled, source-checked prose during provider outages.
type contextRecall struct {
	key      string
	sources  map[float64]string
	memories map[float64][]any
}

// Opaque state travels with the existing run so replacing Core cannot discard
// useful outage context. Every entry is checked against current sources again.
func (cached contextRecall) snapshot() *j.Object {
	messages := []any{}
	for id, source := range cached.sources {
		messages = append(messages, []any{id, source, cached.memories[id]})
	}
	return j.New("key", cached.key, "messages", messages)
}

func restoreContextRecall(state *j.Object, key string) contextRecall {
	cached := contextRecall{key: key, sources: map[float64]string{}, memories: map[float64][]any{}}
	if state.Get("key") != key {
		return cached
	}
	for _, entry := range values(state.Get("messages")) {
		row := values(entry)
		if len(row) != 3 {
			continue
		}
		id := contextNumber(row[0])
		cached.sources[id], cached.memories[id] = stringValue(row[1]), values(row[2])
	}
	return cached
}

func songyaRecall(ctx context.Context, user string, settings *j.Object, messages []any) ([]any, error) {
	base := j.Trim(stringValue(settings.Get("songyaBaseUrl")))
	if base == "" {
		base = "http://127.0.0.1:8664"
	}
	owners := []any{user}
	if user != "clara" {
		owners = append(owners, "clara")
	}
	data, err := json.Marshal(j.New("messages", messages, "owners", owners))
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 65*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(base, "/")+"/api/recall", bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	var raw json.RawMessage
	if err = json.NewDecoder(response.Body).Decode(&raw); err != nil {
		return nil, err
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		return nil, err
	}
	value := objectValue(decoded)
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		if message := stringValue(value.Get("error")); message != "" {
			return nil, errors.New(message)
		}
		return nil, fmt.Errorf("Songya recall returned HTTP %d", response.StatusCode)
	}
	results, ok := value.Get("results").([]any)
	invalid := errors.New("Songya returned an incomplete recall response")
	if !ok || len(results) != len(messages) {
		return nil, invalid
	}
	for _, entry := range results {
		row := objectValue(entry)
		_, complete := row.Get("incomplete").(bool)
		items, ok := row.Get("items").([]any)
		status := row.Get("status")
		if row.Get("mode") != "semantic" || !complete || !ok || (status != "ready" && status != "partial" && status != "unavailable") {
			return nil, invalid
		}
		for _, item := range items {
			memory := objectValue(item)
			_, id := memory.Get("id").(string)
			_, content := memory.Get("content").(string)
			if !id || !content {
				return nil, invalid
			}
			if memory.Get("score") == nil {
				memory.Set("score", nil)
			}
		}
	}
	return results, nil
}

func (h *Handler) contextDocument(input *j.Object) (*j.Object, error) {
	reply := h.conversations.Call(j.New("op", "read", "directory", input.Get("directory"), "id", input.Get("sessionId")), nil)
	if reply.Get("error") != nil {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return objectValue(objectValue(reply.Get("value")).Get("chat")), nil
}

func (h *Handler) recallMessages(input, chat *j.Object) ([]*j.Object, error) {
	if chat == nil {
		return nil, nil
	}
	meta := objectValue(chat.Get("metadata")).Get("meta")
	classification := conversations.ContextMetadata(objectValue(meta))
	internal, inner := classification.Get("internal"), classification.Get("innerThought") == true
	ids, selected := input.Get("messageIds").([]any)
	wanted := map[float64]bool{}
	for _, id := range ids {
		wanted[contextNumber(id)] = true
	}
	result := []*j.Object{}
	for _, item := range values(chat.Get("messages")) {
		message := objectValue(item)
		if message.Get("state") != "final" || selected && !wanted[contextNumber(message.Get("id"))] || internal == true && !inner && message.Get("role") == "user" {
			continue
		}
		text := chatcontext.RecallText(message)
		if text != "" && !chatcontext.IsContinuation(text) {
			result = append(result, message)
		}
	}
	return result, nil
}

func cachedRecall(memories []any) []any {
	result := []any{}
	for _, item := range memories {
		memory := objectValue(item).Copy()
		content := stringValue(memory.Get("content"))
		if !strings.HasPrefix(content, "[Cached Songya recall;") {
			content = "[Cached Songya recall; refresh is incomplete]\n" + content
		}
		memory.Set("content", content)
		result = append(result, memory)
	}
	return result
}

func (h *Handler) contextRecollections(ctx context.Context, user string, input *j.Object) (any, *j.Object, error) {
	settings := objectValue(input.Get("settings"))
	if objectValue(settings.Get("memoryContext")).Get("enabled") == false {
		return []any{}, nil, nil
	}
	keyBytes, _ := json.Marshal([]any{input.Get("directory"), input.Get("sessionId"), user, settings.Get("songyaBaseUrl")})
	key := string(keyBytes)
	h.recallMu.Lock()
	old := restoreContextRecall(objectValue(input.Get("recallState")), key)
	for _, entry := range h.recalls {
		if entry.key == key {
			old = entry
			break
		}
	}
	h.recallMu.Unlock()
	chat, err := h.contextDocument(input)
	if err != nil {
		return nil, nil, err
	}
	messages, err := h.recallMessages(input, chat)
	if err != nil {
		return nil, nil, err
	}
	// Rank new evidence by the newest source, without relocating earlier injections.
	for a, b := 0, len(messages)-1; a < b; a, b = a+1, b-1 {
		messages[a], messages[b] = messages[b], messages[a]
	}
	sources := map[float64]string{}
	texts := []any{}
	previous := map[float64][]any{}
	for _, message := range messages {
		id, source := contextNumber(message.Get("id")), chatcontext.RecallSource(message)
		sources[id] = source
		texts = append(texts, chatcontext.RecallText(message))
		if old.sources[id] == source {
			previous[id] = old.memories[id]
		}
	}
	batches := []any{}
	if len(texts) > 0 {
		batches, err = songyaRecall(ctx, user, settings, texts)
	}
	if ctx.Err() != nil {
		return nil, nil, ctx.Err()
	}
	if err != nil {
		log.Printf("Songya recall unavailable; retaining available context: %v", err)
	}
	// Re-read after network I/O, including on failure. Edited/deleted/ineligible
	// sources cannot receive results or stale cached prose.
	latest, readErr := h.contextDocument(input)
	if readErr != nil {
		return nil, nil, readErr
	}
	current, readErr := h.recallMessages(input, latest)
	if readErr != nil {
		return nil, nil, readErr
	}
	eligible := map[float64]string{}
	for _, message := range current {
		eligible[contextNumber(message.Get("id"))] = chatcontext.RecallSource(message)
	}
	candidates, fallback := []any{}, []any{}
	initialAnchors := map[string]float64{}
	for index, message := range messages {
		id := contextNumber(message.Get("id"))
		if eligible[id] != sources[id] {
			continue
		}
		items := []any{}
		if err != nil {
			if previous[id] == nil {
				continue
			}
			fallback = append(fallback, cachedRecall(previous[id])...)
		} else {
			batch := objectValue(batches[index])
			items = append(items, values(batch.Get("items"))...)
			if batch.Get("incomplete") == true {
				log.Printf("Songya recall is partial: %s", j.Encode(batch.Get("diagnostics")))
				ids := map[string]bool{}
				for _, item := range items {
					ids[stringValue(objectValue(item).Get("id"))] = true
				}
				for _, item := range cachedRecall(previous[id]) {
					if !ids[stringValue(objectValue(item).Get("id"))] {
						fallback = append(fallback, item)
					}
				}
			}
		}
		for _, item := range items {
			mid := stringValue(objectValue(item).Get("id"))
			if _, exists := initialAnchors[mid]; !exists {
				initialAnchors[mid] = id
			}
		}
		candidates = append(candidates, items...)
	}
	// Fresh evidence takes precedence over outage copies from any source.
	candidates = append(candidates, fallback...)
	byID := map[string]*j.Object{}
	for _, item := range candidates {
		memory := objectValue(item)
		if id := stringValue(memory.Get("id")); byID[id] == nil {
			byID[id] = memory
		}
	}
	result := []any{}
	memories := map[float64][]any{}
	seen := map[string]bool{}
	latestID := float64(0)
	for _, message := range messages {
		id := contextNumber(message.Get("id"))
		if eligible[id] != sources[id] || err != nil && previous[id] == nil {
			continue
		}
		if latestID == 0 {
			latestID = id
		}
		memories[id] = []any{}
		for _, item := range previous[id] {
			oldMemory := objectValue(item)
			mid := stringValue(oldMemory.Get("id"))
			if fresh := byID[mid]; fresh != nil && !seen[mid] {
				// Scores and retrieval paths can change while the record does not.
				// Preserve the exact earlier block unless its evidence changed.
				memory := fresh
				if j.DeepEqual(fresh.Get("content"), oldMemory.Get("content")) {
					memory = oldMemory
				}
				memories[id] = append(memories[id], memory)
				seen[mid] = true
			}
		}
	}
	if latestID != 0 {
		for _, item := range candidates {
			mid := stringValue(objectValue(item).Get("id"))
			if !seen[mid] {
				anchor := latestID
				if len(old.sources) == 0 {
					if initial := initialAnchors[mid]; memories[initial] != nil {
						anchor = initial
					}
				}
				memories[anchor] = append(memories[anchor], byID[mid])
				seen[mid] = true
			}
		}
	}
	for _, message := range messages {
		id := contextNumber(message.Get("id"))
		if items, ok := memories[id]; ok {
			result = append(result, []any{id, items})
		}
	}
	if err == nil {
		h.recallMu.Lock()
		for index, entry := range h.recalls {
			if entry.key == key {
				h.recalls = append(h.recalls[:index], h.recalls[index+1:]...)
				break
			}
		}
		old = contextRecall{key, sources, memories}
		h.recalls = append(h.recalls, old)
		if len(h.recalls) > 32 {
			h.recalls = h.recalls[1:]
		}
		h.recallMu.Unlock()
	}
	return result, old.snapshot(), nil
}
