package domains

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// One foreground invocation composes the response loop, canonical live run and
// execution owner. It never forwards model callbacks to the application host.
type chatForeground struct {
	c                                  *chatExecutionContext
	id, host, acknowledgement          string
	run, prepared                      *j.Object
	messages                           *chatMessages
	tools, steered, accepted, failures []any
	window                             float64
	streamStart, attemptStart, attempt int
	requestIndex                       any
	background                         bool
	terminal                           string
	retained                           *j.Object
	stage                              string
	operation, streamSequence          int
}

func (f *chatForeground) publicationID() string {
	if f.retained == nil {
		return uuid()
	}
	f.operation++
	return fmt.Sprintf("retained:%s:%g:%d:%s:%d", f.id, contextNumber(f.requestIndex), f.attempt, f.stage, f.operation)
}

func (f *chatForeground) live(command string, fields *j.Object) (any, error) {
	q := j.New("command", command, "userId", f.c.user, "id", f.id, "executionHost", f.host, "callId", f.publicationID()).Merge(fields)
	if f.retained == nil && f.acknowledgement != "" {
		q.Set("ack", []any{f.acknowledgement})
	}
	for {
		if errors.Is(context.Cause(f.c.ctx), conversations.ErrJobDetached) {
			return nil, conversations.ErrJobDetached
		}
		reply := f.c.h.liveRuns.Call(f.c.h.done, q)
		if !reply.Has("error") {
			if state := objectValue(reply.Get("run")); state != nil {
				f.run = state
			}
			f.acknowledgement = stringValue(q.Get("callId"))
			return reply.Get("value"), nil
		}
		if reply.Get("storage") != true {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		if err := executionPause(f.c.h.done, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
}

func (f *chatForeground) snapshot() error {
	state, err := f.c.h.liveRuns.Snapshot(f.c.user, f.id)
	if err == nil && state == nil {
		err = errors.New("Chat run is no longer available")
	}
	if err == nil {
		f.run = state
	}
	return err
}

func (f *chatForeground) activity(name string, fields *j.Object) error {
	event := j.New("type", name, "scope", "chat", "runId", f.id, "userId", f.c.user)
	if f.c.session != "" {
		event.Set("sessionId", f.c.session)
	}
	if contextNumber(f.run.Get("assistantMessageId")) > 0 {
		event.Set("assistantMessageId", f.run.Get("assistantMessageId"))
	}
	if f.retained != nil {
		publication := f.c.h.publishRunActivity(f.c.ctx, f.c.user, f.publicationID(), event.Merge(fields), true)
		return f.c.h.activity.delivered(f.c.ctx, publication)
	}
	return f.c.h.activity.delivered(f.c.h.done, f.c.h.activity.emit(event.Merge(fields), true))
}

func (f *chatForeground) parts(parts []any) (bool, error) {
	value, err := f.live("parts", j.New("parts", parts))
	return value == true, err
}

func (f *chatForeground) checkpoints(messages []any) error {
	value, err := f.c.exposure.toolResults("checkpoint-parts", j.New("messages", messages))
	if err == nil && len(values(value)) > 0 {
		_, err = f.parts(values(value))
	}
	return err
}

func (f *chatForeground) activeFailures(ids []any) ([]any, error) {
	if f.c.session == "" {
		return nil, nil
	}
	input := j.New("user", f.c.user, "op", "events", "sessionId", f.c.session)
	if ids != nil {
		input.Set("ids", ids)
	}
	reply := f.c.h.toolFailureRecovery(f.c.ctx, input)
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return values(reply.Get("result")), nil
}

func (f *chatForeground) pending() (*j.Object, error) {
	if err := f.snapshot(); err != nil {
		return nil, err
	}
	failures, err := f.activeFailures(values(f.c.body.Get("toolFailureIds")))
	return j.New("steering", len(values(f.run.Get("steeringQueue"))) > 0, "failures", len(failures) > 0), err
}

func (f *chatForeground) releaseModel() {
	if f.background {
		f.c.h.backgroundModels.Add(-1)
		f.background = false
	}
}

func (f *chatForeground) emit(event *j.Object) error {
	if f.retained != nil {
		f.streamSequence++
		f.stage, f.operation = fmt.Sprintf("stream:%d", f.streamSequence), 0
	}
	if event.Get("type") == "chat-result" {
		f.terminal = stringValue(objectValue(event.Get("result")).Get("error"))
		return nil
	}
	if event.Get("type") != "turn-event" {
		return nil
	}
	part := objectValue(event.Get("event"))
	switch part.Get("kind") {
	case "activity":
		return f.activity(stringValue(part.Get("name")), objectValue(part.Get("data")))
	case "text":
		_, err := f.live("text", j.New("text", part.Get("text")))
		return err
	default:
		_, err := f.live("event", j.New("event", j.New("type", "context", "usage", part.Get("usage"))))
		return err
	}
}

func (f *chatForeground) execute() error {
	if err := f.snapshot(); err != nil {
		return err
	}
	resuming := f.retained != nil && f.retained.Get("context") != nil
	if resuming {
		f.restoreChat()
	} else {
		f.messages = newChatMessages(f.c)
		f.window = chatcontext.PlanningWindow(f.c.settings.Get("contextSize"), f.c.modelWindow)
		f.accepted = append([]any{}, values(f.c.body.Get("resumeJobIds"))...)
	}
	if f.retained != nil {
		f.c.exposure.deferAcks = true
	}
	defer f.releaseModel()
	defer func() {
		if !errors.Is(context.Cause(f.c.ctx), conversations.ErrJobDetached) {
			_, _ = f.c.h.jobCall(f.c.user, "releaseFailures", f.id)
		}
	}()
	if !resuming && len(f.accepted) > 0 {
		value, err := f.c.exposure.toolResults("checkpoint-resume", j.New("ids", f.accepted, "sessionId", f.c.session, "budget", chatcontext.ResultContextBudget(f.window)))
		if err != nil {
			return err
		}
		messages := []any{j.New("role", "system", "name", "clara_recovery", "content", value)}
		f.messages.append(messages, nil, true)
		if err := f.checkpoints(messages); err != nil {
			return err
		}
	}
	userText := ""
	if !truthy(f.c.body.Get("newThoughtMessageId")) {
		for index := len(values(f.c.body.Get("messages"))) - 1; index >= 0; index-- {
			message := objectValue(values(f.c.body.Get("messages"))[index])
			if message.Get("role") == "user" {
				userText = conversations.DisplayText(conversations.NormalizeContent(message.Get("content")))
				break
			}
		}
	}
	if !resuming && userText != "" {
		if err := f.activity("chat.user.message", j.New("text", userText, "messageCount", len(values(f.c.body.Get("messages"))))); err != nil {
			return err
		}
	}
	if !resuming {
		if err := f.activity("chat.started", j.New("agentId", f.c.body.Get("agentId"), "skillId", f.c.body.Get("skillId"), "model", f.c.settings.Get("defaultModel"), "messageCount", len(values(f.c.body.Get("messages"))))); err != nil {
			return err
		}
	}
	request := j.New("model", f.c.settings.Get("defaultModel"), "maxTokens", f.c.body.Get("maxTokens"))
	if f.c.temperature != nil {
		request.Set("temperature", f.c.temperature)
	}
	if f.c.route.Has("effectiveReasoningEffort") {
		request.Set("reasoningEffort", f.c.route.Get("effectiveReasoningEffort"))
	}
	inner := f.c.classification.Get("innerThought") == true || f.c.classification.Get("profile") == "inner_autonomy" || f.c.classification.Get("privateWorker") == true
	input := j.New("client", f.c.route.Get("client"), "configuredWindow", f.c.settings.Get("contextSize"), "modelWindow", f.c.modelWindow,
		"contextFormats", func() any {
			frame, _ := chatcontext.NewSystemContextFrame(f.c.frame)
			if frame == nil {
				return j.New()
			}
			return frame.Template.Formats()
		}(), "newThought", f.c.body.Has("newThoughtMessageId"), "toolIntentGuard", f.c.settings.Get("toolIntentGuard"), "userText", userText,
		"requiresAnswer", !inner && f.c.classification.Get("profile") == "chat" && f.c.body.Get("followUp") != true && f.c.assembled.Get("autonomous") != true,
		"request", request, "templateDirectory", filepath.Join(f.c.h.root, "model-templates"))
	execute := response.Execute
	if f.retained != nil {
		input.Set("continuation", f.retained.Get("loop"))
		execute = f.retainedRequest
	}
	err := response.ExecuteChatWithRequest(f.c.ctx, input, f.emit, f.callback, execute)
	if err == nil && f.terminal != "" {
		err = errors.New(f.terminal)
	}
	return err
}

func (f *chatForeground) callback(event *j.Object) (*j.Object, error) {
	if f.retained != nil {
		data := objectValue(event.Get("data"))
		if data.Has("requestIndex") {
			f.requestIndex = data.Get("requestIndex")
		}
		f.stage, f.operation = stringValue(event.Get("type"))+":"+stringValue(event.Get("name")), 0
		if event.Get("type") == "chat-callback" && event.Get("name") == "checkpoint" {
			return j.New(), f.checkpointChat(data)
		}
	}
	switch event.Get("type") {
	case "xml-ids":
		calls := []any{}
		for index, call := range values(event.Get("calls")) {
			id := "xml-" + uuid()
			if f.retained != nil {
				id = fmt.Sprintf("xml-%s-%g-%d", f.id, contextNumber(f.requestIndex), index)
			}
			calls = append(calls, objectValue(call).Copy().Merge(j.New("id", id)))
		}
		return j.New("calls", calls), nil
	case "request", "request-check":
		if err := f.snapshot(); err != nil {
			return nil, err
		}
		if f.attempt > 0 && len(values(f.run.Get("steeringQueue"))) > 0 {
			return j.New("superseded", true), nil
		}
		if event.Get("type") == "request" && f.c.session != "" {
			captured := event.Get("capturedAt")
			if captured == nil {
				captured = float64(time.Now().UnixMilli())
			}
			_, err := f.c.h.sentContext(f.c.ctx, j.New("command", "save", "directory", f.c.directory, "sessionId", f.c.session,
				"snapshot", j.New("template", objectValue(f.c.frame.Get("template")).Get("source"), "memoryOmissions", f.prepared.Get("memoryOmissions"), "source", "sent", "capturedAt", captured, "runId", f.id, "requestIndex", f.requestIndex, "request", event.Get("request"))))
			return j.New(), err
		}
		return j.New(), nil
	case "loop":
		f.attempt++
		if _, err := f.live("retry", j.New("start", float64(f.attemptStart), "attempt", float64(f.attempt))); err != nil {
			return nil, err
		}
		if err := f.activity("llm.retry", j.New("attempt", float64(f.attempt))); err != nil {
			return nil, err
		}
		if err := f.c.ctx.Err(); err != nil {
			return nil, err
		}
		return j.New("superseded", len(values(f.run.Get("steeringQueue"))) > 0), nil
	}
	if event.Get("type") != "chat-callback" {
		return nil, errors.New("Unknown native chat callback")
	}
	data := objectValue(event.Get("data"))
	switch event.Get("name") {
	case "state":
		if f.c.classification.Get("innerThought") == true {
			value, err := f.c.h.conversationState("thought", j.New("command", "state", "directory", filepath.Join(f.c.h.root, "users/clara/chats"), "id", f.c.session))
			return j.New("thoughtActive", objectValue(value).Get("status") == "active"), err
		}
		return j.New("thoughtActive", true), nil
	case "step":
		value, err := f.live("drain", nil)
		f.steered = values(value)
		transcript := strings.TrimSpace(stringValue(f.run.Get("assistantContent"))) != "" || len(values(f.run.Get("toolParts"))) > 0 || len(values(f.run.Get("pendingMessageEvents"))) > 0
		for _, value := range values(f.run.Get("streamEvents"))[min(int(contextNumber(f.run.Get("messageEventStart"))), len(values(f.run.Get("streamEvents")))):] {
			switch objectValue(value).Get("type") {
			case "image", "audio", "video":
				transcript = true
			}
		}
		return j.New("steered", len(f.steered), "hasTranscript", f.c.session != "" && transcript), err
	case "split":
		return j.New(), f.split(nil)
	case "steer":
		ids := []any{}
		for _, value := range f.steered {
			entry := objectValue(value)
			ids = append(ids, entry.Get("messageId"))
			present := false
			for _, value := range f.messages.current {
				message := objectValue(value)
				ref := objectValue(f.messages.references[message])
				if message.Get("role") == "user" && ref.Get("sessionId") == f.c.session && ref.Get("messageId") == entry.Get("messageId") {
					present = true
					if !chatcontext.RuntimeObservation(message) && !slices.Contains(f.messages.active, value) {
						f.messages.active = append(f.messages.active, value)
					}
				}
			}
			// Preparation may already have read an accepted steer from the
			// canonical transcript. Acknowledge its delivery without repeating it.
			if present {
				continue
			}
			projection, err := f.c.h.projectContextMessage(f.c.ctx, f.c.user, j.New("message", j.New("id", entry.Get("messageId"), "created_at", entry.Get("createdAt"), "role", "user", "content", entry.Get("content")), "options", j.New("model", f.c.settings.Get("defaultModel"), "sessionId", f.c.session), "supportsTools", response.ModelCapabilities(stringValue(f.c.settings.Get("defaultModel"))).Get("tools")))
			if err != nil {
				return nil, err
			}
			messages := values(projection.Get("messages"))
			f.messages.append(messages, projection.Get("reference"), false)
			for _, value := range messages {
				message := objectValue(value)
				if message.Get("role") == "user" && !chatcontext.RuntimeObservation(message) {
					f.messages.active = append(f.messages.active, value)
				}
			}
		}
		if err := f.split(ids); err != nil {
			return nil, err
		}
		return j.New(), f.activity("chat.steer", j.New("deliveredIds", ids, "requestIndex", data.Get("requestIndex")))
	case "failures":
		return j.New(), f.takeFailures()
	case "prepare":
		return f.prepare(data)
	case "begin-turn":
		f.requestIndex = data.Get("requestIndex")
		f.streamSequence = 0

		if _, err := f.live("phase", j.New("phase", "responding")); err != nil {
			return nil, err
		}
		start, err := f.live("begin", nil)
		f.attemptStart, f.attempt = int(contextNumber(start)), 0
		f.streamStart = f.attemptStart
		f.releaseModel()
		if f.c.route.Get("subconsciousModel") == true || f.c.classification.Get("profile") == "inner_thought" || f.c.classification.Get("profile") == "inner_autonomy" {
			f.c.h.backgroundModels.Add(1)
			f.background = true
		}
		return j.New(), err
	case "stream-status":
		f.releaseModel()
		if err := f.snapshot(); err != nil {
			return nil, err
		}
		emitted := slices.ContainsFunc(values(f.run.Get("pendingMessageEvents")), func(value any) bool {
			return objectValue(value).Get("type") == "text"
		})
		for _, value := range values(f.run.Get("streamEvents"))[min(f.streamStart, len(values(f.run.Get("streamEvents")))):] {
			emitted = emitted || objectValue(value).Get("type") == "text"
		}
		return j.New("emittedText", emitted), nil
	case "consumed":
		return f.consumed(data)
	case "append":
		f.append(objectValue(data.Get("message")), data.Get("transient") == true)
		return j.New(), nil
	case "tools":
		continuation := j.New("agentId", f.c.body.Get("agentId"), "temperature", f.c.body.Get("temperature"), "maxTokens", f.c.body.Get("maxTokens"))
		if f.c.skill != nil {
			continuation.Set("skillId", f.c.skill.Get("id"))
		}
		messages, err := f.c.exposure.executeCalls(f.run, values(data.Get("toolCalls")), data.Get("requestIndex"), f.c.workspace, f.accepted, chatcontext.ResultContextBudget(contextNumber(data.Get("contextWindow"))), continuation, f.parts, f.activity)
		if err != nil {
			return nil, err
		}
		f.messages.append(messages, j.New("sessionId", f.c.session, "messageId", f.run.Get("assistantMessageId")), false)
		f.tools, err = f.c.exposure.definitions("visible")
		return j.New(), err
	case "stop-steering":
		pending, err := f.pending()
		if err == nil && pending.Get("steering") != true && pending.Get("failures") != true {
			_, err = f.live("stop-steering", nil)
			if err == nil {
				// Input accepted after the earlier snapshot still belongs to this
				// run. Closing admission prevents later steers, not its delivery.
				return f.pending()
			}
		}
		return pending, err
	}
	return nil, fmt.Errorf("Unknown native chat callback: %s", event.Get("name"))
}

func (f *chatForeground) split(ids []any) error {
	value, err := f.live("split", nil)
	if err == nil {
		if ids == nil {
			ids = []any{}
		}
		_, err = f.live("event", j.New("event", j.New("type", "steer", "deliveredIds", ids, "assistantMessageId", value)))
	}
	return err
}

func (f *chatForeground) append(message *j.Object, transient bool) {
	if message.Get("role") != "assistant" {
		f.messages.append([]any{message}, nil, transient)
		return
	}
	reference := j.New("sessionId", f.c.session, "messageId", f.run.Get("assistantMessageId"), "createdAt", f.run.Get("assistantMessageCreatedAt"))
	projection := chatcontext.ProjectReference(message, reference)
	if projection.Get("drop") == true {
		return
	}
	if projection.Has("content") {
		message = message.Copy().Merge(j.New("content", projection.Get("content")))
	}
	if f.c.session != "" && contextNumber(reference.Get("messageId")) > 0 {
		f.messages.append([]any{chatcontext.SourceObservation(reference, "assistant", nil)}, reference, false)
	}
	f.messages.append([]any{message}, reference, transient)
}

var chatSavedResult = regexp.MustCompile(`job:[^\s"\\:]+:result`)

func (f *chatForeground) consumed(data *j.Object) (*j.Object, error) {
	f.releaseModel()
	called := []any{}
	for _, value := range values(data.Get("toolCalls")) {
		if name := objectValue(objectValue(value).Get("function")).Get("name"); truthy(name) {
			called = append(called, name)
		}
	}
	if err := f.c.exposure.complete(called); err != nil {
		return nil, err
	}
	if _, err := f.c.h.jobCall(f.c.user, "ackFailures", f.failures, f.id); err != nil {
		return nil, err
	}
	observations, saved := []any{}, false
	for _, value := range f.messages.current {
		message := objectValue(value)
		if message.Get("role") != "tool" && !chatcontext.RuntimeObservation(message) && !slices.Contains(f.messages.transient, value) {
			continue
		}
		if text, ok := message.Get("content").(string); ok {
			observations = append(observations, text)
			saved = saved || strings.HasPrefix(text, "Runtime tool checkpoint ") || chatSavedResult.MatchString(text)
		}
	}
	if saved && f.c.session != "" {
		if _, err := f.c.exposure.toolResults("checkpoint-ack", j.New("sessionId", f.c.session, "contents", observations)); err != nil {
			return nil, err
		}
	}
	f.failures, f.messages.transient = nil, nil
	return f.pending()
}

func (f *chatForeground) takeFailures() error {
	if f.c.session == "" {
		return nil
	}
	available, err := f.activeFailures(values(f.c.body.Get("toolFailureIds")))
	if err != nil {
		return err
	}
	ids := []any{}
	for _, value := range available {
		ids = append(ids, objectValue(value).Get("id"))
	}
	value, err := f.c.exposure.toolResults("failure-context", j.New("sessionId", f.c.session, "runId", f.id, "ids", ids, "budget", chatcontext.ResultContextBudget(chatcontext.PlanningWindow(f.c.settings.Get("contextSize"), f.c.modelWindow))))
	if err != nil {
		return err
	}
	claimed := objectValue(value)
	for _, id := range values(claimed.Get("jobIds")) {
		if !slices.Contains(f.accepted, id) {
			f.accepted = append(f.accepted, id)
		}
	}
	messages := values(claimed.Get("messages"))
	if err := f.checkpoints(messages); err != nil {
		return err
	}
	f.messages.append(messages, nil, true)
	f.failures = append(f.failures, values(claimed.Get("ids"))...)
	return nil
}

func (f *chatForeground) prepare(data *j.Object) (*j.Object, error) {
	var err error
	f.tools, err = f.c.exposure.definitions("visible")
	if err != nil {
		return nil, err
	}
	window := contextNumber(data.Get("contextWindow"))
	if len(f.messages.transient) > 0 {
		value, err := f.c.exposure.toolResults("checkpoint-collapse", j.New("messages", f.messages.transient, "sessionId", f.c.session, "budget", chatcontext.ResultContextBudget(window)))
		if err != nil {
			return nil, err
		}
		if collapsed := objectValue(value); collapsed != nil {
			indexes := values(collapsed.Get("indexes"))
			old := []any{}
			for _, value := range indexes {
				old = append(old, f.messages.transient[int(contextNumber(value))])
			}
			replacement := collapsed.Get("message")
			f.messages.references[objectValue(replacement)] = f.messages.references[objectValue(old[0])]
			replace := func(messages []any) []any {
				result := []any{}
				for _, value := range messages {
					if !slices.Contains(old, value) {
						result = append(result, value)
					} else if value == old[0] {
						result = append(result, replacement)
					}
				}
				return result
			}
			f.messages.current, f.messages.transient = replace(f.messages.current), replace(f.messages.transient)
			if collapsed.Get("publish") == true {
				if err := f.checkpoints([]any{replacement}); err != nil {
					return nil, err
				}
			}
		}
	}
	f.prepared, err = f.messages.prepare(window, f.tools, data.Get("newThought") == true)
	if err != nil {
		return nil, err
	}
	f.window = window
	if contextNumber(f.prepared.Get("omittedMessages")) > 0 {
		if err := f.activity("chat.context.window_changed", j.New("requestIndex", data.Get("requestIndex"), "omittedMessages", f.prepared.Get("omittedMessages"), "inputTokens", f.prepared.Get("inputTokens"))); err != nil {
			return nil, err
		}
	}
	refreshed, err := f.c.exposure.definitions("visible")
	return j.New("request", j.New("contextAuthoritative", true, "messages", f.prepared.Get("messages")), "tools", f.tools, "refreshedTools", refreshed), err
}
