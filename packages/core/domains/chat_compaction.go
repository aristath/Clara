package domains

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Only opened chats and completed responses enter this disposable work queue.
// Canonical summaries remain inside their existing conversation file.
type compactEntry struct {
	user, directory, session string
	through                  float64
	due                      int64
	priority                 bool
	record                   *j.Object
}

type chatCompactor struct {
	h         *Handler
	ctx       context.Context
	cancel    context.CancelFunc
	mu        sync.Mutex
	pending   []compactEntry
	running   chan struct{}
	active    *compactEntry
	loopDone  chan struct{}
	quiescing bool
}

func newChatCompactor(h *Handler) *chatCompactor {
	ctx, cancel := context.WithCancel(h.done)
	return &chatCompactor{h: h, ctx: ctx, cancel: cancel}
}

func (c *chatCompactor) schedule(entry compactEntry) error {
	if entry.through == 0 {
		run, err := c.h.liveRuns.Lookup(entry.user, entry.session, "")
		if err != nil {
			return err
		}
		if run.Get("status") == "running" {
			return nil
		}
		chat, err := c.h.contextDocument(j.New("directory", entry.directory, "sessionId", entry.session))
		if err != nil {
			return err
		}
		for _, value := range values(chat.Get("messages")) {
			if message := objectValue(value); message.Get("role") == "assistant" {
				entry.through = contextNumber(message.Get("id"))
			}
		}
		if entry.through == 0 {
			return nil
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ctx.Err() != nil || c.quiescing && entry.record == nil {
		return nil
	}
	for i, pending := range c.pending {
		if pending.directory == entry.directory && pending.session == entry.session {
			if entry.priority {
				if entry.record == nil {
					entry.record = pending.record
				}
				c.pending[i] = entry
				c.h.compactionVersion.Add(1)
			} else if entry.record != nil && pending.record == nil {
				c.pending[i].record = entry.record
				c.h.compactionVersion.Add(1)
			}
			return nil
		}
	}
	c.pending = append(c.pending, entry)
	c.h.compactionVersion.Add(1)
	return nil
}

func (c *chatCompactor) tick(now int64) error {
	c.mu.Lock()
	if c.ctx.Err() != nil || c.running != nil || len(c.pending) == 0 {
		c.mu.Unlock()
		return nil
	}
	c.mu.Unlock()
	for _, item := range c.h.nativeAgentWork() {
		if objectValue(item).Get("kind") != "inner" {
			return nil
		}
	}
	c.mu.Lock()
	if c.ctx.Err() != nil || c.running != nil {
		c.mu.Unlock()
		return nil
	}
	index := -1
	for i, entry := range c.pending {
		if c.quiescing && entry.record == nil {
			continue
		}
		if (entry.due <= now || c.quiescing && entry.record != nil) && (index < 0 || entry.priority) {
			index = i
			if entry.priority {
				break
			}
		}
	}
	if index < 0 {
		c.mu.Unlock()
		return nil
	}
	entry := c.pending[index]
	entry.priority = false
	c.pending = append(c.pending[:index], c.pending[index+1:]...)
	done := make(chan struct{})
	c.running = done
	active := entry
	c.active = &active
	c.h.compactionVersion.Add(1)
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.running = nil
		c.active = nil
		c.h.compactionVersion.Add(1)
		close(done)
		c.mu.Unlock()
	}()
	var due int64
	var more bool
	err := c.h.rememberObservations(c.ctx)
	if err == nil {
		due, more, err = c.prepare(&entry, now)
	}
	if err != nil && c.ctx.Err() == nil {
		log.Printf("Chat compaction deferred for %s; source history remains available: %v", entry.session, err)
		due, more = now+300000, true
	}
	if more {
		entry.due = due
		// A newer priority request keeps its position and completed boundary.
		if scheduleErr := c.schedule(entry); err == nil {
			err = scheduleErr
		}
	}
	return err
}

func (c *chatCompactor) prepare(entry *compactEntry, now int64) (int64, bool, error) {
	if entry.record != nil {
		_, err := c.h.publishConversationMutation(c.ctx, entry.user, j.New("directory", entry.directory, "sessionId", entry.session, "command", "compact-record", "record", entry.record))
		if err == nil {
			entry.record = nil
		}
		return 0, true, err
	}
	loaded := c.h.setting(entry.user, "load", nil)
	if loaded.Has("error") {
		return 0, false, errors.New(stringValue(loaded.Get("error")))
	}
	configuration := objectValue(loaded.Get("result"))
	recipe := settings.ResolveChatCompaction(configuration.Get("chatCompaction"))
	input := j.New("directory", entry.directory, "sessionId", entry.session)
	chat, err := c.h.contextDocument(input)
	if err != nil {
		return 0, false, err
	}
	messages := values(chat.Get("messages"))
	through := -1
	for i, value := range messages {
		if contextNumber(objectValue(value).Get("id")) == entry.through {
			through = i
			break
		}
	}
	var message *j.Object
	var retryAt int64
	for i := through; i >= 0; i-- {
		candidate := objectValue(messages[i])
		count, err := chatcontext.CompactWordCount(chatcontext.CompactSegments(candidate, false))
		if err != nil {
			return 0, false, err
		}
		if chatcontext.Run(j.New("op", "compactable", "args", []any{count})).Get("result") != true {
			continue
		}
		record := chatcontext.ReadCompactRecord(objectValue(candidate.Get("compact")), candidate, chatcontext.Fingerprint(recipe))
		due := int64(contextNumber(record.Get("retryAt")))
		if record == nil || due != 0 && due <= now {
			message = j.Clone(candidate).(*j.Object)
			break
		}
		if due > now && (retryAt == 0 || due < retryAt) {
			retryAt = due
		}
	}
	if message == nil {
		return retryAt, retryAt != 0, nil
	}
	ctx, cancel := context.WithTimeout(c.ctx, 120*time.Second)
	defer cancel()
	record, err := c.h.compactMessage(ctx, message, configuration, recipe, float64(now))
	if err != nil {
		return 0, false, err
	}
	if err := c.ctx.Err(); err != nil {
		return 0, false, err
	}
	entry.record = record
	c.mu.Lock()
	if c.active != nil {
		c.active.record = record
		c.h.compactionVersion.Add(1)
	}
	c.mu.Unlock()
	return c.prepare(entry, now)
}

func (h *Handler) compactMessage(ctx context.Context, message, configuration, recipe *j.Object, now float64) (*j.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normalized := j.New("id", message.Get("id"), "role", message.Get("role"), "content", conversations.NormalizeContent(message.Get("content")))
	segments := chatcontext.CompactSegments(normalized, false)
	outcomes := []any{}
	count, err := chatcontext.CompactWordCount(segments)
	if err != nil {
		return nil, err
	}
	if chatcontext.Run(j.New("op", "compactable", "args", []any{count})).Get("result") != true {
		return chatcontext.FinishCompaction(message, recipe, now, outcomes, segments), nil
	}
	connection := response.SubconsciousConnection(configuration)
	client := response.ModelConnection(connection.Get("baseUrl"), connection.Get("apiKey"), "background")
	client.Set("idleTimeoutMs", 0)
	for _, value := range segments {
		segment := objectValue(value)
		if segment.Get("type") != "text" {
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		params := response.SubconsciousRequest(j.New("prompt", stringValue(recipe.Get("prompt"))+"\n\n"+stringValue(segment.Get("text")), "model", recipe.Get("model"), "temperature", 0, "thinking", false, "max_tokens", 256))
		var raw *j.Object
		h.backgroundModels.Add(1)
		err := response.Execute(ctx, j.New("client", client, "params", params, "templateDirectory", h.root+"/model-templates", "options", j.New("maxRetries", 0)),
			func(event *j.Object) error {
				if event.Get("type") == "result" {
					raw = objectValue(event.Get("result"))
				}
				return nil
			},
			func(*j.Object) (*j.Object, error) { return j.New(), nil })
		h.backgroundModels.Add(-1)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var outcome *j.Object
		if err == nil {
			outcome, err = response.SubconsciousResponse(raw, j.New("model", recipe.Get("model")), 0)
		}
		if err != nil {
			outcome = j.New("failed", true)
		}
		outcomes = append(outcomes, outcome)
	}
	return chatcontext.FinishCompaction(message, recipe, now, outcomes, segments), nil
}

func (c *chatCompactor) stop() {
	c.mu.Lock()
	// A Core replacement retains the queue in its surviving observation. The
	// explicit lifecycle stop removes the owner pointer before calling here.
	if c.active != nil {
		c.pending = append(c.pending, *c.active)
		c.active = nil
		c.h.compactionVersion.Add(1)
	}
	c.cancel()
	done := c.running
	c.mu.Unlock()
	if done != nil {
		<-done
	}
}
