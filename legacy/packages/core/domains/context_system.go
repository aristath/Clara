package domains

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	identity "github.com/aristath/go-identity"
	settings "github.com/aristath/go-settings"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

func (h *Handler) contextProvider(ctx context.Context, user, provider string, input *j.Object) (any, error) {
	if provider == "sound-catalog" {
		return h.soundQuery(ctx, user, j.New("op", "context"))
	}
	return h.callback(ctx, "contextProvider", user, j.New("provider", provider).Merge(input))
}

func readContextText(path string) (string, error) {
	file, _, err := storage.OpenReadFile(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return "", err
	}
	decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
	return string(decoded), err
}

func (h *Handler) systemContext(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	chat := input.Get("kind") != "tool"
	var session *j.Object
	var err error
	if chat && truthy(input.Get("sessionId")) {
		value, readErr := h.conversationRead(j.New("directory", input.Get("directory"), "sessionId", input.Get("sessionId"), "userId", user), "store-session")
		if readErr != nil {
			return nil, readErr
		}
		session = objectValue(value)
	}
	meta, _ := j.Decode([]byte(stringValue(session.Get("meta"))))
	classification := conversations.ContextMetadata(objectValue(meta))
	mode := stringValue(classification.Get("mode"))
	runtimeInput := input.Copy().Merge(j.New("brief", mode == "chat" && (input.Get("kind") == "chat" || truthy(input.Get("sessionId")))))
	autonomy, worker := objectValue(classification.Get("autonomy")), objectValue(classification.Get("worker"))
	inner := classification.Get("innerThought") == true
	template, err := chatcontext.LoadContextTemplate(h.root, h.appRoot, mode)
	if err != nil {
		return nil, err
	}
	tools := input.Get("toolsEnabled") != false
	available, visible := values(input.Get("availableTools")), values(input.Get("visibleTools"))
	permitted, err := h.conversationState("tool-policy", j.New("command", "permitted", "scope", input.Get("permissionScope"), "names", []any{"todo_query", "conversation_memory_read"}, "userId", user))
	if err != nil {
		return nil, err
	}
	todos := chat && slices.Contains(values(permitted), any("todo_query"))
	scope := objectValue(input.Get("permissionScope"))
	working := (truthy(input.Get("sessionId")) || truthy(scope.Get("sessionId")) || truthy(input.Get("workingMemory"))) && slices.Contains(values(permitted), any("conversation_memory_read"))
	setting := objectValue(input.Get("settings"))
	discovery := []any{}
	if tools {
		discovery = append(discovery, values(input.Get("discoveryToolNames"))...)
	}
	text := func(key string) string { return stringValue(input.Get(key)) }
	schemas := []string{}
	for _, schema := range values(input.Get("toolSchemas")) {
		schemas = append(schemas, string(j.Encode(schema)))
	}
	values := j.New("IS_CHAT", chat, "SONGYA_MEMORY", tools, "PRIVATE_WORKER", worker != nil && mode != "chat", "NEW_THOUGHT", chat && input.Get("newThought") == true, "FOLLOW_UP", chat && input.Get("newThought") == true && input.Get("followUp") == true, "RUNTIME_CONTEXT", true, "TODOS_AVAILABLE", todos, "EVENTS_AVAILABLE", chat, "WORKING_MEMORY_AVAILABLE", working, "TOOLS_ENABLED", tools, "SPEECH_AVAILABLE", tools && slices.Contains(available, any("generate_speech")), "WORKSPACE", text("workspace"), "ADDITIONAL_INSTRUCTIONS", j.Trim(text("additionalSystemPrompt")), "DISCOVERY_TOOL_NAMES", string(j.Encode(discovery)), "PLAYBOOK_ID", text("playbookId"), "PLAYBOOK_CWD", text("playbookCwd"), "WORKING_MEMORY", text("workingMemory"), "MCP_GUIDES", input.Get("mcpGuides"), "TOOL_SCHEMAS", strings.Join(schemas, "\n"), "REASONING_HIGH", input.Get("reasoningEffort") == "high" || input.Get("reasoningEffort") == "xhigh", "REASONING_LOW", input.Get("reasoningEffort") == "low")
	if tools && template.UsesPrefix("IMAGE_") && (slices.Contains(visible, any("generate_image")) || slices.Contains(visible, any("edit_image"))) {
		catalog, readErr := h.imageCatalog(ctx)
		if readErr != nil {
			log.Printf("image catalog context lookup skipped: %v", readErr)
		} else {
			warnings, _ := objectValue(catalog).Get("warnings").([]any)
			for _, warning := range warnings {
				log.Print(warning)
			}
			values.Merge(chatcontext.ImageCatalogValues(objectValue(catalog)))
		}
	}
	if chat {
		q := h.identityRequest(user)
		q.Op, q.Mode = "load", mode
		loaded := identity.Run(q)
		identityValue := objectValue(wireObject(loaded).Get("result"))
		for _, warning := range loaded.Warnings {
			log.Print(warning)
		}
		if loaded.Error != "" {
			log.Printf("SOUL unavailable; conversation continues: %s", loaded.Error)
		}
		soul, userText := stringValue(identityValue.Get("soul")), stringValue(identityValue.Get("user"))
		if j.Trim(soul) == "" {
			soul = ""
		}
		if mode != "chat" || j.Trim(userText) == "" {
			userText = ""
		}
		voice := ""
		if session != nil {
			locked, lockErr := h.conversationState("privacy", j.New("command", "locked", "directory", input.Get("directory"), "row", session, "userId", user))
			if lockErr != nil {
				return nil, lockErr
			}
			listening := objectValue(meta).Get("listening_mode")
			if truthy(session.Get("archived_at")) || locked == true || listening != "wake" && listening != "always-on" {
				listening = "disabled"
			}
			voice = string(j.Encode(j.New("listening_mode", listening)))
		}
		values.Merge(j.New("SOUL", soul, "USER", userText, "SESSION_ID", text("sessionId"), "RECENT_MESSAGES", settings.ResolveChatCompaction(setting.Get("chatCompaction")).Get("recentMessages"), "AGENT_INSTRUCTIONS", objectValue(input.Get("agent")).Get("systemPrompt"), "SKILL", objectValue(input.Get("forcedSkill")).Get("content"), "SKILL_NAME", objectValue(input.Get("forcedSkill")).Get("name"), "USER_AUTONOMY", objectValue(autonomy.Get("system")).Get("autonomyKind") == "user", "VOICE_PREFERENCES", voice, "MEMORY_ENABLED", objectValue(setting.Get("memoryContext")).Get("enabled") != false, "TODOS", ""))
		if tools && slices.Contains(available, any("play_sfx")) {
			if sound, soundErr := h.contextProvider(ctx, user, "sound-catalog", nil); soundErr == nil {
				values.Set("SOUND_CATALOG", sound)
			} else {
				log.Printf("sound catalog context lookup skipped: %v", soundErr)
			}
		}
		if todos {
			values.Set("TODOS", h.contextTodos(ctx, runtimeInput))
		}
		values.Set("ROOM", h.contextRoom(ctx, user, setting, runtimeInput))
		if inner {
			path := filepath.Join(h.root, "INNER_THOUGHT.md")
			content, readErr := readContextText(path)
			if errors.Is(readErr, os.ErrNotExist) {
				content, readErr = readContextText(filepath.Join(h.appRoot, "data/INNER_THOUGHT.md"))
			}
			if readErr != nil {
				return nil, readErr
			}
			values.Set("INNER_THOUGHT", content)
		}
		if system := objectValue(autonomy.Get("system")); system.Get("autonomyKind") == "generic" && system.Get("topic") != nil {
			content, readErr := h.conversationState("topic", j.New("command", "read", "directory", filepath.Join(h.root, "subconscious-topics"), "name", system.Get("topic")))
			if readErr != nil {
				return nil, readErr
			}
			if content != nil {
				values.Set("AUTONOMY_TOPIC", content)
				values.Set("AUTONOMY_TOPIC_NAME", system.Get("topic"))
			}
		}
		if events, readErr := h.contextEvents(ctx, runtimeInput); readErr == nil {
			values.Set("EVENTS", events)
		} else {
			log.Printf("event context lookup skipped: %v", readErr)
			values.Set("EVENTS", "Calendar events are temporarily unavailable; existing events were not changed.")
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return j.New("template", j.New("text", template.Text, "source", template.Source), "values", values, "omittedMessages", input.Get("omittedMessages"), "newThought", input.Get("newThought")), nil
}

func (h *Handler) contextRoom(ctx context.Context, user string, setting, input *j.Object) string {
	q := j.New("op", "context", "usersRoot", filepath.Join(h.root, "users"), "user", user, "defaultUser", h.defaultUser, "limit", settings.PresenceContextLimit(setting.Get("presenceContextMessages")))
	if input.Get("brief") == true && contextNumber(q.Get("limit")) > 0 {
		q.Set("limit", float64(5))
	}
	reply := identity.RunPresence(q)
	for reply.Get("dates") != nil && ctx.Err() == nil {
		dates, err := resolvePresenceDates(values(reply.Get("dates")), objectValue(q.Get("dates")))
		if err != nil {
			break
		}
		q.Set("dates", dates)
		reply = identity.RunPresence(q)
	}
	room := stringValue(reply.Get("result"))
	if reply.Get("error") != nil || reply.Get("dates") != nil {
		room = "Saved presence is temporarily unavailable."
	}
	for _, item := range values(input.Get("mcpHandles")) {
		handle := objectValue(item)
		if handle.Get("name") != "weather" {
			continue
		}
		found := false
		for _, tool := range values(handle.Get("tools")) {
			if objectValue(tool).Get("name") == "get_weather_details" {
				found = true
				break
			}
		}
		if !found {
			continue
		}
		weather, err := h.contextProvider(ctx, user, "weather", j.New("handle", handle))
		if err == nil && truthy(weather) {
			room += "\nOutside in Corinth: " + stringValue(weather) + "."
		}
		break
	}
	return room
}

func (h *Handler) contextTodos(ctx context.Context, input *j.Object) string {
	fields := j.New("options", j.New("done", false, "archived", false))
	value, err := h.agendaRunContext(ctx, "todos", "query", fields)
	if err != nil {
		return "Shared TODO reminders are temporarily unavailable; no items were changed."
	}
	items := values(value)
	brief := input.Get("brief") == true
	dueTimes := map[float64]float64{}
	if brief {
		now := float64(time.Now().UnixMilli())
		if input.Get("now") != nil {
			now = contextNumber(input.Get("now"))
		}
		dated, events := []any{}, []any{}
		for _, entry := range items {
			item := objectValue(entry)
			if truthy(item.Get("dueAt")) {
				dated = append(dated, item)
				events = append(events, j.New("id", item.Get("id"), "title", item.Get("title"), "at", item.Get("dueAt"), "duration", "PT0S"))
			}
		}
		var bounds any
		var boundsErr error
		if len(events) > 0 {
			// The date owner uses a subprocess: batch the ordinary path.
			bounds, boundsErr = h.dateQuery(ctx, j.New("operation", "bounds", "events", events))
		}
		selected := []any{}
		for index, entry := range dated {
			item := objectValue(entry)
			var bound *j.Object
			if rows := values(bounds); boundsErr == nil && len(rows) == len(dated) {
				bound = objectValue(rows[index])
			} else {
				// Isolate a damaged date without losing the other reminders.
				one, err := h.dateQuery(ctx, j.New("operation", "bounds", "events", []any{events[index]}))
				if rows := values(one); err == nil && len(rows) == 1 {
					bound = objectValue(rows[0])
				}
			}
			due := now
			if bound != nil {
				due = contextNumber(bound.Get("startEpochMs"))
			}
			// An unreadable date keeps its concise reminder available for repair.
			if due <= now+float64(24*time.Hour/time.Millisecond) {
				selected = append(selected, item)
				dueTimes[contextNumber(item.Get("id"))] = due
			}
		}
		items = selected
	}
	slices.SortStableFunc(items, func(a, b any) int {
		x, y := objectValue(a), objectValue(b)
		if brief {
			xDue, yDue := dueTimes[contextNumber(x.Get("id"))], dueTimes[contextNumber(y.Get("id"))]
			if xDue < yDue {
				return -1
			}
			if xDue > yDue {
				return 1
			}
		}
		delta := contextNumber(y.Get("createdAt")) - contextNumber(x.Get("createdAt"))
		if delta == 0 {
			delta = contextNumber(y.Get("id")) - contextNumber(x.Get("id"))
		}
		if delta < 0 {
			return -1
		}
		if delta > 0 {
			return 1
		}
		return 0
	})
	lines := []string{}
	for index, entry := range items {
		if index == 10 {
			break
		}
		item := objectValue(entry)
		row := j.New("id", item.Get("id"), "title", item.Get("title"))
		if !brief {
			row.Set("description", item.Get("description"))
		}
		if truthy(item.Get("dueAt")) {
			row.Set("due", item.Get("dueAt"))
		}
		lines = append(lines, string(j.Encode(row)))
	}
	if brief && len(lines) == 0 {
		return "No overdue reminders or reminders due in the next 24 hours. Other open TODOs remain available through todo_query."
	}
	return strings.Join(lines, "\n")
}

func (h *Handler) contextEvents(ctx context.Context, input *j.Object) (string, error) {
	now := time.Now().UnixMilli()
	if input.Get("now") != nil {
		now = int64(contextNumber(input.Get("now")))
	}
	lines := []string{}
	warnings := []string{}
	brief := input.Get("brief") == true
	for _, past := range []bool{true, false} {
		if past && (brief || input.Get("includePast") == false) || !past && input.Get("includeUpcoming") == false {
			continue
		}
		from, to := now, now+14*24*60*60*1000
		if past {
			from, to = now-14*24*60*60*1000, now-1
		}
		fields := j.New("eventsDirectory", filepath.Join(h.root, "shared/events"), "from", float64(from), "to", float64(to), "limit", float64(10), "descending", past, "startsOnly", !past)
		if brief {
			fields.Set("to", float64(now+int64(24*time.Hour/time.Millisecond)))
			fields.Set("startsOnly", false)
		}
		for _, key := range []string{"eventsDirectory", "eventHandle"} {
			if input.Get(key) != nil {
				fields.Set(key, input.Get(key))
			}
		}
		value, err := h.agendaCalendar(ctx, "occurrences", fields)
		if err != nil {
			return "", err
		}
		result := objectValue(value)
		for _, warning := range values(result.Get("warnings")) {
			text := stringValue(warning)
			if !slices.Contains(warnings, text) {
				warnings = append(warnings, text)
			}
		}
		occurrences := values(result.Get("occurrences"))
		if len(occurrences) == 0 {
			continue
		}
		if len(lines) > 0 {
			lines = append(lines, "")
		}
		header := "Upcoming:"
		if past {
			header = "Past:"
		}
		lines = append(lines, header)
		for _, entry := range occurrences {
			item := objectValue(entry)
			parts := []string{"event_id=" + j.String(item.Get("itemId")), "at=" + string(j.Encode(item.Get("at")))}
			if item.Get("duration") != "PT0S" {
				parts = append(parts, "duration="+j.String(item.Get("duration")))
			}
			if truthy(item.Get("allDay")) {
				parts = append(parts, "all_day=true")
			}
			if truthy(item.Get("recurring")) {
				parts = append(parts, "recurring=true")
			}
			body := stringValue(item.Get("title"))
			if description := j.Trim(stringValue(item.Get("description"))); !brief && description != "" {
				body += ": " + description
			}
			if meta := objectValue(item.Get("metadata")); !brief && len(meta.Keys()) > 0 {
				body += " metadata=" + string(j.Encode(meta))
			}
			lines = append(lines, fmt.Sprintf("- (%s) %s", strings.Join(parts, " "), body))
		}
	}
	if len(warnings) > 0 {
		if len(lines) > 0 {
			lines = append(lines, "")
		}
		lines = append(lines, "Calendar warnings:")
		for _, warning := range warnings {
			lines = append(lines, "- "+warning)
		}
	}
	return strings.Join(lines, "\n"), nil
}
