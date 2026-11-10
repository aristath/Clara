package domains

import (
	"context"
	"errors"
	"log"
	"slices"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) contextInnerObservations(input *j.Object) ([]any, []any, error) {
	entries, err := h.conversationState("thought", j.New("command", "observations", "id", input.Get("sessionId"), "directory", input.Get("directory")))
	if err != nil {
		return nil, nil, err
	}
	messages, refs := []any{}, []any{}
	for _, entry := range values(entries) {
		item := objectValue(entry)
		messages = append(messages, j.New("role", "system", "name", "clara_inner_reflection", "content", "<clara_inner_reflection>\n"+chatcontext.RuntimeJSON(j.New("id", item.Get("id"), "memory", false, "thought", item.Get("text")))+"\n</clara_inner_reflection>"))
		refs = append(refs, j.New("sessionId", input.Get("sessionId"), "messageId", item.Get("anchorId")))
	}
	return messages, refs, nil
}

// Select, recall only the selected sources, and reselect with their memories.
// The same path serves initial assembly, continuations and context previews.
func (h *Handler) selectSystemContext(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	frame, err := chatcontext.NewSystemContextFrame(objectValue(input.Get("frame")))
	if err != nil {
		return nil, err
	}
	messages := append([]any{}, values(input.Get("messages"))...)
	count := h.contextTokenCounter(ctx, input)
	options := objectValue(input.Get("options")).Copy()
	appended, appendedRefs := []any{}, []any{}
	if input.Get("refreshObservations") == true && truthy(input.Get("sessionId")) {
		observations, refs, err := h.contextInnerObservations(input)
		if err != nil {
			return nil, err
		}
		references := append([]any{}, values(options.Get("references"))...)
		identities := append([]any{}, values(options.Get("identities"))...)
		for index, entry := range observations {
			content := objectValue(entry).Get("content")
			found := false
			for _, message := range messages {
				if j.DeepEqual(objectValue(message).Get("content"), content) {
					found = true
					break
				}
			}
			if found {
				continue
			}
			appended = append(appended, entry)
			appendedRefs = append(appendedRefs, refs[index])
			identities = append(identities, float64(len(messages)))
			messages = append(messages, entry)
			references = append(references, refs[index])
		}
		options.Set("references", references)
		options.Set("identities", identities)
	}
	memories := options.Get("recollections")
	recallState := objectValue(input.Get("recallState"))
	if truthy(input.Get("sessionId")) && input.Get("retrieveMemories") != false {
		preliminary, err := frame.ProjectCounted(messages, options.Copy().Without("recollections"), count)
		if err != nil {
			return nil, err
		}
		ids := []any{}
		references := values(options.Get("references"))
		for _, entry := range values(preliminary.Get("sourceIndices")) {
			index := int(contextNumber(entry))
			if index >= len(references) {
				continue
			}
			if ref := objectValue(references[index]); ref != nil && !slices.Contains(ids, ref.Get("messageId")) {
				ids = append(ids, ref.Get("messageId"))
			}
		}
		anchor := any(nil)
		afterToolCallID := ""
		for i := len(references) - 1; i >= 0; i-- {
			if ref := objectValue(references[i]); ref.Get("messageId") != nil {
				anchor = ref.Get("messageId")
				for at := i; at >= 0 && at < len(messages); at-- {
					if objectValue(references[at]).Get("messageId") != anchor {
						break
					}
					wire := objectValue(messages[at])
					if wire.Get("role") == "tool" {
						afterToolCallID = stringValue(wire.Get("tool_call_id"))
						break
					}
				}
				break
			}
		}
		memories, recallState, err = h.contextRecollections(ctx, user, j.New("directory", input.Get("directory"), "sessionId", input.Get("sessionId"), "settings", input.Get("settings"), "messageIds", ids, "appendAfter", anchor, "afterToolCallId", afterToolCallID, "recallState", recallState))
		if err != nil {
			return nil, err
		}
	}
	if memories == nil {
		memories = []any{}
	}
	frame.RecallStatus = stringValue(recallState.Get("notice"))
	options.Set("recollections", memories)
	selected, err := frame.ProjectCounted(messages, options, count)
	if err != nil {
		return nil, err
	}
	selected.Set("recollections", memories)
	selected.Set("recallState", recallState)
	selected.Set("recallStatus", frame.RecallStatus)
	selected.Set("appended", appended)
	selected.Set("appendedReferences", appendedRefs)
	return selected, nil
}

// Selection leaves unchanged messages as nil patches. Restore their original
// identity rather than sending those transport placeholders to the model.
func selectedContextMessage(original []any, selected *j.Object, index int, patch any) any {
	if selected.Has("headerIndex") && contextNumber(selected.Get("headerIndex")) == float64(index) && selected.Get("header") != nil {
		return selected.Get("header")
	}
	if index < 0 {
		return patch
	}
	message := objectValue(original[index])
	if patch != nil {
		return message.Copy().Merge(objectValue(patch))
	}
	return message
}

func contextText(message *j.Object) string {
	var text strings.Builder
	for _, entry := range values(conversations.NormalizeContent(message.Get("content")).Get("parts")) {
		part := objectValue(entry)
		if part.Get("type") == "text" {
			text.WriteString(stringValue(part.Get("text")))
		}
	}
	return text.String()
}

// assembleChatContext owns the full source -> compact view -> planning ->
// selected recall -> final selection -> retained media pipeline. The execution
// host supplies model/tool facts and retains its actual leases and live jobs.
func (h *Handler) assembleChatContext(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	setting := objectValue(input.Get("settings"))
	entries := values(input.Get("entries"))
	var chat *j.Object
	var err error
	classification := conversations.ContextMetadata(nil)
	if truthy(input.Get("sessionId")) {
		chat, err = h.contextDocument(input)
		if err != nil {
			return nil, err
		}
		classification = conversations.ContextMetadata(objectValue(objectValue(chat.Get("metadata")).Get("meta")))
		entries = []any{}
		for _, entry := range values(chat.Get("messages")) {
			message := objectValue(entry)
			if message.Get("state") != "final" {
				continue
			}
			role := "assistant"
			if message.Get("role") == "user" {
				role = "user"
			}
			entries = append(entries, j.New("message", j.New("id", message.Get("id"), "created_at", message.Get("created_at"), "role", role, "content", message.Get("content"))))
		}
	}
	requestIDs := []any{}
	var request, latest any
	for _, entry := range entries {
		message := objectValue(objectValue(entry).Get("message"))
		if message.Get("role") == "user" {
			latest = message.Get("id")
			if !chatcontext.IsContinuation(contextText(message)) {
				request = message.Get("id")
			}
		}
	}
	for _, id := range []any{request, latest} {
		if truthy(id) && !slices.Contains(requestIDs, id) {
			requestIDs = append(requestIDs, id)
		}
	}
	compaction := settings.ResolveChatCompaction(setting.Get("chatCompaction"))
	views := entries
	if truthy(input.Get("sessionId")) {
		sources, counts, records := []any{}, []any{}, []any{}
		compactionReady := true
		for _, entry := range entries {
			message := objectValue(objectValue(entry).Get("message"))
			source := message.Copy().Merge(j.New("content", conversations.NormalizeContent(message.Get("content"))))
			sources = append(sources, source)
			count, err := chatcontext.CompactWordCount(chatcontext.CompactSegments(source, false))
			if err != nil {
				log.Printf("Compaction word boundaries unavailable; retaining original messages: %v", err)
				compactionReady = false
				break
			}
			counts = append(counts, float64(count))
		}
		if compactionReady {
			for _, message := range values(chat.Get("messages")) {
				row := objectValue(message)
				if row.Get("state") == "final" {
					records = append(records, row.Get("compact"))
				}
			}
			views = []any{}
			for index, entry := range chatcontext.CompactViews(sources, records, counts, contextNumber(compaction.Get("recentMessages")), chatcontext.Fingerprint(compaction)) {
				view, original := objectValue(entry), objectValue(entries[index])
				message := objectValue(original.Get("message"))
				if view.Get("unchanged") == true || message.Get("id") == input.Get("newThoughtMessageId") || message.Get("role") == "user" && slices.Contains(requestIDs, message.Get("id")) {
					views = append(views, original)
					continue
				}
				views = append(views, j.New("message", message.Copy().Merge(j.New("content", view.Get("content"))), "segments", view.Get("segments"), "compacted", view.Get("compacted") == true))
			}
		}
	}
	inner := classification.Get("innerThought") == true
	worker := objectValue(classification.Get("worker"))
	privateWorker := worker != nil && conversations.IsInnerProfile(stringValue(objectValue(worker.Get("system")).Get("profile")))
	if worker != nil && objectValue(worker.Get("system")).Get("ownerUserId") != user {
		return nil, errors.New("Worker session ownership mismatch")
	}
	autonomous := objectValue(classification.Get("autonomy")) != nil || inner || privateWorker
	var runtimeInput any = objectValue(classification.Get("autonomy")) != nil
	if inner {
		runtimeInput = "inner_thought"
	} else if privateWorker {
		runtimeInput = "private_branch"
	}
	var autonomyID any
	if autonomous {
		autonomyID = latest
	}
	frameSnapshot := objectValue(input.Get("frame"))
	frame, err := chatcontext.NewSystemContextFrame(frameSnapshot)
	if err != nil {
		return nil, err
	}
	combined := []any{j.New("role", "system", "content", frame.Render("header", 0, false))}
	refs := []any{nil}
	entryIndices := [][]int{}
	entryObservations := make([][]int, len(views))
	observations, observationRefs := []any{}, []any{}
	if truthy(input.Get("sessionId")) {
		observations, observationRefs, err = h.contextInnerObservations(input)
		if err != nil {
			return nil, err
		}
	}
	projections := []*j.Object{}
	unavailable := float64(0)
	latestUser := -1
	for index, entry := range views {
		if objectValue(objectValue(entry).Get("message")).Get("role") == "user" {
			latestUser = index
		}
	}
	for viewIndex, entry := range views {
		view := objectValue(entry)
		message := objectValue(view.Get("message"))
		option := j.New("model", setting.Get("defaultModel"), "sessionId", input.Get("sessionId"), "preserveReasoning", input.Has("newThoughtMessageId") && message.Get("id") == input.Get("newThoughtMessageId"), "runtimeInput", runtimeInput)
		project := view.Copy().Merge(j.New("options", option, "supportsTools", response.ModelCapabilities(stringValue(setting.Get("defaultModel"))).Get("tools")))
		projection, err := h.projectContextMessage(ctx, user, project)
		if err != nil {
			media := false
			for _, value := range values(conversations.NormalizeContent(message.Get("content")).Get("parts")) {
				kind := objectValue(value).Get("type")
				media = media || kind == "image" || kind == "video"
			}
			id := message.Get("id")
			protected := viewIndex == latestUser || id != nil && (slices.Contains(requestIDs, id) || id == input.Get("newThoughtMessageId"))
			if !media || protected || ctx.Err() != nil {
				return nil, err
			}
			// An unavailable older attachment is not an empty source or a guessed
			// token cost. Omit its whole source from this model view, count the
			// remaining real messages, and retry it on the next assembly.
			planned, failure := h.projectContextMessage(ctx, user, project.Copy().Merge(j.New("planning", true)))
			if failure != nil {
				return nil, err
			}
			unavailable += float64(len(values(planned.Get("messages"))))
			log.Printf("Older chat attachment omitted from model context; original source retained: %v", err)
			projections = append(projections, nil)
			entryIndices = append(entryIndices, nil)
			continue
		}
		projections = append(projections, projection)
		indices := []int{}
		for _, wire := range values(projection.Get("messages")) {
			indices = append(indices, len(combined))
			combined = append(combined, wire)
			refs = append(refs, projection.Get("reference"))
		}
		entryIndices = append(entryIndices, indices)
		for index, observation := range observations {
			if objectValue(observationRefs[index]).Get("messageId") == message.Get("id") {
				entryObservations[viewIndex] = append(entryObservations[viewIndex], len(combined))
				combined = append(combined, observation)
				refs = append(refs, observationRefs[index])
			}
		}
	}
	window := chatcontext.PlanningWindow(setting.Get("contextSize"), input.Get("modelContextWindow"))
	protected, identities := []any{}, []any{}
	for index := range combined {
		identities = append(identities, float64(index))
		id := objectValue(refs[index]).Get("messageId")
		if id != nil && (slices.Contains(requestIDs, id) || id == input.Get("newThoughtMessageId") || id == autonomyID) {
			protected = append(protected, float64(index))
		}
	}
	selection := j.New("tools", input.Get("tools"), "tokenLimit", window-chatcontext.Margin(window)-chatcontext.Reserve(window, input.Get("maxTokens")), "protectedIndices", protected, "identities", identities, "references", refs)
	selected, err := h.selectSystemContext(ctx, user, input.Copy().Merge(j.New("messages", combined, "options", selection, "frame", frameSnapshot.Copy().Merge(j.New("omittedMessages", frame.Omitted+unavailable)))))
	if err != nil {
		return nil, err
	}
	retained := map[int]bool{}
	for _, entry := range values(selected.Get("sourceIndices")) {
		retained[int(contextNumber(entry))] = true
	}
	clean, cleanRefs, autonomyIndices := []any{}, []any{}, []any{}
	for index, entry := range views {
		keep := false
		for _, wireIndex := range entryIndices[index] {
			if retained[wireIndex] {
				keep = true
				break
			}
		}
		if !keep {
			continue
		}
		view := objectValue(entry)
		message := objectValue(view.Get("message"))
		projection := projections[index]
		for _, wire := range values(projection.Get("messages")) {
			if autonomous && objectValue(projection.Get("reference")).Get("messageId") == autonomyID {
				autonomyIndices = append(autonomyIndices, float64(len(clean)))
			}
			clean = append(clean, wire)
			cleanRefs = append(cleanRefs, projection.Get("reference"))
		}
		for _, combinedIndex := range entryObservations[index] {
			if !retained[combinedIndex] {
				continue
			}
			if autonomous && message.Get("id") == autonomyID {
				autonomyIndices = append(autonomyIndices, float64(len(clean)))
			}
			clean = append(clean, combined[combinedIndex])
			cleanRefs = append(cleanRefs, refs[combinedIndex])
		}
	}
	omitted := contextNumber(selected.Get("omittedMessages")) + unavailable
	snapshot := frameSnapshot.Copy().Merge(j.New("omittedMessages", frame.Omitted+omitted, "recallStatus", selected.Get("recallStatus")))
	return j.New("requestMessageIds", requestIDs, "cleanMessages", clean, "references", cleanRefs, "autonomyInputIndices", autonomyIndices, "autonomous", autonomous, "recollections", selected.Get("recollections"), "recallState", selected.Get("recallState"), "systemMessages", []any{selected.Get("header")}, "frame", snapshot, "omittedMessages", omitted), nil
}
