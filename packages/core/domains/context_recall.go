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
// retains source-checked evidence between user-message cleanup boundaries.
type contextRecall struct {
	key           string
	sources       map[float64]string
	memories      map[float64][]any
	notice        string
	userMessageID float64
}

// Opaque state travels with the existing run so replacing Core cannot discard
// useful outage context. Every entry is checked against current sources again.
func (cached contextRecall) snapshot() *j.Object {
	messages := []any{}
	for id, source := range cached.sources {
		messages = append(messages, []any{id, source, cached.memories[id]})
	}
	return j.New("key", cached.key, "messages", messages, "notice", cached.notice, "userMessageId", cached.userMessageID)
}

func restoreContextRecall(state *j.Object, key string) contextRecall {
	cached := contextRecall{key: key, sources: map[float64]string{}, memories: map[float64][]any{}, notice: stringValue(state.Get("notice"))}
	if state.Get("key") != key {
		return cached
	}
	cached.userMessageID = contextNumber(state.Get("userMessageId"))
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
	batches, _, err := songyaRecallKnown(ctx, user, settings, messages, nil)
	return batches, err
}

func songyaRecallKnown(ctx context.Context, user string, settings *j.Object, messages, known []any) ([]any, []any, error) {
	base := j.Trim(stringValue(settings.Get("songyaBaseUrl")))
	if base == "" {
		base = "http://127.0.0.1:8664"
	}
	owners := []any{user}
	if user != "clara" {
		owners = append(owners, "clara")
	}
	request := j.New("messages", messages, "owners", owners)
	if len(known) > 0 {
		request.Set("known_ids", known)
	}
	data, err := json.Marshal(request)
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 65*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(base, "/")+"/api/recall", bytes.NewReader(data))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer response.Body.Close()
	var raw json.RawMessage
	if err = json.NewDecoder(response.Body).Decode(&raw); err != nil {
		return nil, nil, err
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		return nil, nil, err
	}
	value := objectValue(decoded)
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		if message := stringValue(value.Get("error")); message != "" {
			return nil, nil, errors.New(message)
		}
		return nil, nil, fmt.Errorf("Songya recall returned HTTP %d", response.StatusCode)
	}
	results, ok := value.Get("results").([]any)
	invalid := errors.New("Songya returned an incomplete recall response")
	if !ok || len(results) != len(messages) {
		return nil, nil, invalid
	}
	for _, entry := range results {
		row := objectValue(entry)
		_, complete := row.Get("incomplete").(bool)
		items, ok := row.Get("items").([]any)
		status := row.Get("status")
		if row.Get("mode") != "semantic" || !complete || !ok || (status != "ready" && status != "partial" && status != "unavailable") {
			return nil, nil, invalid
		}
		for _, item := range items {
			memory := objectValue(item)
			_, id := memory.Get("id").(string)
			_, content := memory.Get("content").(string)
			if !id || !content {
				return nil, nil, invalid
			}
			if memory.Get("score") == nil {
				memory.Set("score", nil)
			}
		}
	}
	return results, values(value.Get("known")), nil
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

// Within a user turn, keep emitted evidence immutable. Source anchors are layout positions; refreshed
// record versions and confirmed withdrawals are appended at the current carrier.
func (h *Handler) contextRecollections(ctx context.Context, user string, input *j.Object) (any, *j.Object, error) {
	settings := objectValue(input.Get("settings"))
	if objectValue(settings.Get("memoryContext")).Get("enabled") == false {
		return []any{}, nil, nil
	}
	keyBytes, _ := json.Marshal([]any{input.Get("directory"), input.Get("sessionId"), user, settings.Get("songyaBaseUrl")})
	key := string(keyBytes)
	release, err := h.acquireContextRecall(ctx, key)
	if err != nil {
		return nil, nil, err
	}
	defer release()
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
	// Do this before Songya starts retrieval/embedding work. Publish the boundary
	// now so retries and response continuations cannot clean the prefix again.
	old = old.beforeUserRecall(chat)
	h.rememberContextRecall(old)
	messages, err := h.recallMessages(input, chat)
	if err != nil {
		return nil, nil, err
	}
	for a, b := 0, len(messages)-1; a < b; a, b = a+1, b-1 {
		messages[a], messages[b] = messages[b], messages[a]
	}
	sources := map[float64]string{}
	texts := []any{}
	for _, message := range messages {
		sources[contextNumber(message.Get("id"))] = chatcontext.RecallSource(message)
		texts = append(texts, chatcontext.RecallText(message))
	}
	known := []any{}
	seenKnown := map[string]bool{}
	// Canonical order establishes the latest retained version for each record.
	for _, value := range values(chat.Get("messages")) {
		id := contextNumber(objectValue(value).Get("id"))
		for _, value := range old.memories[id] {
			memory := objectValue(value)
			mid := stringValue(memory.Get("id"))
			if !seenKnown[mid] {
				seenKnown[mid] = true
				known = append(known, mid)
			}
		}
	}
	batches, knownStates := []any{}, []any{}
	if len(texts) > 0 {
		batches, knownStates, err = songyaRecallKnown(ctx, user, settings, texts, known)
	}
	if ctx.Err() != nil {
		return nil, nil, ctx.Err()
	}
	if err != nil {
		log.Printf("Songya recall unavailable; retaining emitted evidence: %v", err)
	}
	currentChat, readErr := h.contextDocument(input)
	if readErr != nil {
		return nil, nil, readErr
	}
	current, readErr := h.recallMessages(input.Copy().Without("messageIds"), currentChat)
	if readErr != nil {
		return nil, nil, readErr
	}
	eligible := map[float64]string{}
	for _, message := range current {
		eligible[contextNumber(message.Get("id"))] = chatcontext.RecallSource(message)
	}
	carriers := map[float64]string{}
	order := []float64{}
	for _, value := range values(currentChat.Get("messages")) {
		message := objectValue(value)
		id := contextNumber(message.Get("id"))
		carriers[id] = "@anchor:" + string(j.Encode([]any{message.Get("created_at"), message.Get("role")}))
		order = append(order, id)
	}
	memories := map[float64][]any{}
	nextSources := map[float64]string{}
	for id, source := range sources {
		if eligible[id] == source {
			nextSources[id] = source
			memories[id] = []any{}
		}
	}
	retainedLatest := map[string]*j.Object{}
	for _, id := range order {
		prior, ok := old.sources[id]
		if !ok || (eligible[id] != prior && carriers[id] != prior) {
			continue
		}
		nextSources[id] = prior
		memories[id] = append([]any{}, old.memories[id]...)
		for _, value := range memories[id] {
			m := objectValue(value)
			retainedLatest[stringValue(m.Get("id"))] = m
		}
	}
	anchor := contextNumber(input.Get("appendAfter"))
	if carriers[anchor] == "" {
		anchor = 0
		for _, message := range messages {
			id := contextNumber(message.Get("id"))
			if eligible[id] == sources[id] {
				anchor = id
				break
			}
		}
	}
	if anchor != 0 && nextSources[anchor] == "" {
		nextSources[anchor] = carriers[anchor]
		memories[anchor] = []any{}
	}
	notice := ""
	if err != nil {
		notice = "Songya recall is temporarily unavailable. Previously recalled evidence is retained and may need refreshing."
	}
	candidates := []any{}
	fresh := map[string]*j.Object{}
	initial := map[string]float64{}
	if err == nil {
		for index, message := range messages {
			id := contextNumber(message.Get("id"))
			if eligible[id] != sources[id] {
				continue
			}
			batch := objectValue(batches[index])
			if batch.Get("incomplete") == true {
				notice = "Songya recall is incomplete. Previously recalled evidence is retained; missing search results are not deletions."
			}
			for _, value := range values(batch.Get("items")) {
				m := objectValue(value)
				mid := stringValue(m.Get("id"))
				if fresh[mid] == nil {
					fresh[mid] = m
					candidates = append(candidates, m)
					initial[mid] = id
				}
			}
		}
		for _, value := range knownStates {
			state := objectValue(value)
			mid := stringValue(state.Get("id"))
			switch state.Get("status") {
			case "current":
				if item := objectValue(state.Get("item")); item != nil && item.Get("id") == mid {
					fresh[mid] = item
				}
			case "missing", "retracted":
				fresh[mid] = j.New("id", mid, "content", "", "retracted", true)
			case "unknown":
				notice = "Some previously recalled records could not be refreshed. Their last available evidence is retained."
			}
		}
		// Ranked omission cannot withdraw a record. Only knownStates can confirm it.
		for _, mid := range known {
			id := stringValue(mid)
			if m := fresh[id]; m != nil {
				candidates = append(candidates, m)
			}
		}
	}
	for _, value := range candidates {
		memory := objectValue(value)
		mid := stringValue(memory.Get("id"))
		memory = fresh[mid]
		if memory == nil {
			continue
		}
		previous := retainedLatest[mid]
		if previous != nil && chatcontext.RecollectionKey(previous) == chatcontext.RecollectionKey(memory) {
			continue
		}
		if previous == nil && memory.Get("retracted") == true {
			continue
		}
		target := anchor
		if len(old.sources) == 0 {
			if id := initial[mid]; memories[id] != nil {
				target = id
			}
		}
		if target == 0 {
			continue
		}
		copy := memory.Copy()
		if toolID := stringValue(input.Get("afterToolCallId")); toolID != "" {
			copy.Set("afterToolCallId", toolID)
		}
		if previous != nil {
			copy.Set("update", true)
		}
		memories[target] = append(memories[target], copy)
		retainedLatest[mid] = copy
	}
	result := []any{}
	for _, id := range order {
		if items, ok := memories[id]; ok {
			result = append(result, []any{id, items})
		}
	}
	next := contextRecall{key: key, sources: nextSources, memories: memories, notice: notice, userMessageID: old.userMessageID}
	h.rememberContextRecall(next)
	return result, next.snapshot(), nil
}
