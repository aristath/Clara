package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"strings"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) thinkingSettings(user string) (*j.Object, error) {
	loaded := h.setting(user, "load", nil)
	if loaded.Has("error") {
		return nil, errors.New(stringValue(loaded.Get("error")))
	}
	return objectValue(loaded.Get("result")), nil
}

func (h *Handler) autonomyScopes(ctx context.Context) ([]any, error) {
	settings, err := h.thinkingSettings(h.defaultUser)
	if err != nil {
		return nil, err
	}
	if settings.Get("subconsciousEnabled") == false {
		return []any{}, nil
	}
	autonomy := objectValue(settings.Get("autonomy"))
	generic, user := objectValue(autonomy.Get("generic")), objectValue(autonomy.Get("user"))
	entries := []any{}
	add := func(kind, owner, topic string, lane *j.Object) {
		scope := j.New("kind", kind, "userId", owner, "intervalMs", lane.Get("intervalMs"), "minIdleMs", lane.Get("minIdleMs"))
		if topic != "" {
			scope.Set("topic", topic)
		}
		entries = append(entries, j.New("scope", scope, "directory", filepath.Join(h.root, "users", owner), "canonicalUserId", owner))
	}
	if generic.Get("enabled") == true {
		add("generic", "clara", "", generic)
		topics, err := h.thinkingQuery(ctx, h.defaultUser, "topic", j.New("command", "list", "directory", filepath.Join(h.root, "subconscious-topics")))
		if err != nil {
			log.Printf("Autonomy topic discovery deferred: %v", err)
		} else {
			for _, topic := range values(topics) {
				add("generic", "clara", stringValue(topic), generic)
			}
		}
	}
	if user.Get("enabled") == true {
		profiles, err := h.thinkingUsers(ctx)
		if err != nil {
			log.Printf("Autonomy profile discovery deferred: %v", err)
		} else {
			for _, owner := range profiles {
				if owner != "clara" {
					add("user", owner, "", user)
				}
			}
		}
	}
	return entries, nil
}

func (h *Handler) autonomyBusy(ctx context.Context, scope *j.Object, now float64) (bool, error) {
	state, err := h.agentBusyState(ctx, now, contextNumber(scope.Get("minIdleMs")))
	if err != nil {
		return true, err
	}
	value, err := h.thinkingQuery(ctx, stringValue(scope.Get("userId")), "busy", j.New("kind", scope.Get("kind"), "state", state))
	return value == true, err
}

func (h *Handler) autonomyTick(ctx context.Context, fairness *j.Object) (time.Duration, *j.Object, error) {
	frames, err := h.thinkingFrames(ctx, "autonomy")
	if err != nil {
		return time.Second, fairness, err
	}
	accepted := []*j.Object{}
	for _, frame := range frames {
		if err := h.runThinking(ctx, frame); err != nil {
			if ctx.Err() != nil {
				return time.Second, fairness, err
			}
			accepted = append(accepted, objectValue(frame.Get("scope")))
			log.Printf("Autonomy scope retains its accepted continuation: %v", err)
		}
	}
	entries, err := h.autonomyScopes(ctx)
	if err != nil {
		return time.Second, fairness, err
	}
	// A retained admission may precede its schedule publication. Exclude that
	// exact scope while recovering it, without blocking other healthy scopes.
	eligible := []any{}
	for _, value := range entries {
		scope := objectValue(objectValue(value).Get("scope"))
		owned := false
		for _, pending := range accepted {
			owned = owned || scope.Get("kind") == pending.Get("kind") && scope.Get("userId") == pending.Get("userId") && scope.Get("topic") == pending.Get("topic")
		}
		if !owned {
			eligible = append(eligible, value)
		}
	}
	now := float64(conversationTime(ctx).UnixMilli())
	value, err := h.thinkingQuery(ctx, h.defaultUser, "observe", j.New("entries", eligible, "now", now))
	if err != nil {
		return time.Second, fairness, err
	}
	observations := values(value)
	for _, v := range observations {
		entry := objectValue(v)
		if entry.Has("error") {
			continue
		}
		scope := objectValue(entry.Get("scope"))
		record := objectValue(entry.Get("record"))
		var err error
		if cycle := objectValue(record.Get("cycle")); cycle != nil {
			var complete any
			complete, err = h.autonomyCompleted(ctx, scope, cycle)
			entry.Set("completedAt", complete)
		}
		if err == nil && entry.Get("observeBusy") == true && (!entry.Has("completedAt") || entry.Get("completedAt") != nil) {
			var busy bool
			busy, err = h.autonomyBusy(ctx, scope, now)
			entry.Set("busy", busy)
		}
		if err != nil {
			entry.Set("error", err.Error())
		}
	}
	value, err = h.thinkingQuery(ctx, h.defaultUser, "plan", j.New("entries", observations, "fairness", fairness, "now", now))
	if err != nil {
		return time.Second, fairness, err
	}
	plan := objectValue(value)
	fairness = objectValue(plan.Get("fairness"))
	delay := time.Duration(contextNumber(plan.Get("delay"))) * time.Millisecond
	if len(accepted) > 0 && delay > time.Second {
		delay = time.Second
	}
	for _, failure := range values(plan.Get("errors")) {
		log.Printf("Autonomy scope deferred: %s", j.Encode(failure))
	}
	entry := objectValue(plan.Get("entry"))
	if entry == nil {
		return delay, fairness, nil
	}
	scope := objectValue(entry.Get("scope"))
	ran, runErr := h.runAutonomy(ctx, scope, now)
	fields := j.New("entry", entry, "delay", float64(delay/time.Millisecond), "ran", ran, "failed", runErr != nil, "busy", false, "completedAt", nil, "now", float64(conversationTime(ctx).UnixMilli()))
	if !ran && runErr == nil {
		busy, err := h.autonomyBusy(ctx, scope, float64(conversationTime(ctx).UnixMilli()))
		if err != nil {
			return time.Second, fairness, err
		}
		fields.Set("busy", busy)
	}
	result, err := h.thinkingQuery(ctx, stringValue(scope.Get("userId")), "settle", fields)
	if err != nil {
		return time.Second, fairness, err
	}
	if runErr != nil {
		log.Printf("Autonomy cycle deferred: %v", runErr)
	}
	return time.Duration(contextNumber(result)) * time.Millisecond, fairness, nil
}

func localThinkingTime(value any, weekday bool, location *time.Location) string {
	at := time.UnixMilli(int64(contextNumber(value))).In(location)
	format := "2006-01-02 15:04:05"
	if weekday {
		format += " (Monday)"
	}
	return at.Format(format)
}

func (h *Handler) autonomyPrompt(ctx context.Context, scope, settings *j.Object, now float64) (string, bool, error) {
	user, kind := stringValue(scope.Get("userId")), stringValue(scope.Get("kind"))
	sections := []string{}
	if kind == "user" {
		events, err := h.contextEvents(ctx, j.New("now", now, "includePast", false))
		if err != nil || strings.TrimSpace(events) == "" {
			return "", false, nil
		}
		sections = append(sections, events)
		notifications, err := h.thinkingQuery(ctx, user, "notification", j.New("command", "recent"))
		if err != nil {
			return "", false, err
		}
		if len(values(notifications)) > 0 {
			lines := []string{"# Recently sent notifications", "These notifications were already sent to the user. Do not repeat them unless something materially changed.", ""}
			for _, v := range values(notifications) {
				n := objectValue(v)
				lines = append(lines, "- "+localThinkingTime(n.Get("createdAt"), false, conversationTime(ctx).Location())+": "+stringValue(n.Get("text")))
			}
			sections = append(sections, strings.Join(lines, "\n"))
		}
	}
	value, err := h.thinkingQuery(ctx, user, "schedule", j.New("directory", filepath.Join(h.root, "users", user), "command", "read", "scope", scope))
	if err != nil {
		return "", false, err
	}
	state := objectValue(value)
	label := "your own generic autonomy"
	if kind == "user" {
		label = "your autonomy for " + user
	}
	if scope.Has("topic") {
		label = "your subconscious topic: " + stringValue(scope.Get("topic"))
	}
	rest := "configured minimum"
	if state.Get("lastRestMinutes") != nil {
		rest = j.String(state.Get("lastRestMinutes")) + " minutes"
	}
	wake := "not yet scheduled"
	if state.Get("nextWakeAt") != nil {
		wake = localThinkingTime(state.Get("nextWakeAt"), false, conversationTime(ctx).Location())
	}
	lane := objectValue(objectValue(settings.Get("autonomy")).Get(kind))
	schedule, err := h.llmString("autonomy.rest.context", map[string]any{"scope": label, "minimum_minutes": contextNumber(lane.Get("intervalMs")) / 60000, "previous_rest": rest, "previous_wake": wake})
	if err != nil {
		return "", false, err
	}
	sections = append(sections, schedule)
	prompt, err := h.llmString("autonomy."+kind+".prompt", map[string]any{"current_time": localThinkingTime(now, true, conversationTime(ctx).Location()), "user_id": user, "context": strings.TrimSpace(strings.Join(sections, "\n\n"))})
	return prompt, true, err
}

func (h *Handler) runAutonomy(ctx context.Context, scope *j.Object, now float64) (bool, error) {
	user, kind := stringValue(scope.Get("userId")), stringValue(scope.Get("kind"))
	settings, err := h.thinkingSettings(user)
	if err != nil {
		return false, err
	}
	lane := objectValue(objectValue(settings.Get("autonomy")).Get(kind))
	if settings.Get("subconsciousEnabled") == false || lane.Get("enabled") != true {
		return false, nil
	}
	if kind == "user" && !truthy(settings.Get("defaultModel")) {
		return false, nil
	}
	if scope.Has("topic") {
		topic, err := h.thinkingQuery(ctx, user, "topic", j.New("command", "read", "directory", filepath.Join(h.root, "subconscious-topics"), "name", scope.Get("topic")))
		if err != nil {
			return false, err
		}
		if topic == nil {
			return false, nil
		}
	}
	busy, err := h.autonomyBusy(ctx, scope, now)
	if err != nil || busy {
		return false, err
	}
	prompt, relevant, err := h.autonomyPrompt(ctx, scope, settings, now)
	if err != nil || !relevant {
		return false, err
	}
	// Context can await external observations. Recheck enablement and the topic
	// before accepting a cycle, as the predecessor does after that await.
	settings, err = h.thinkingSettings(user)
	if err != nil {
		return false, err
	}
	device, err := h.thinkingSettings(h.defaultUser)
	if err != nil {
		return false, err
	}
	lane = objectValue(objectValue(settings.Get("autonomy")).Get(kind))
	if device.Get("subconsciousEnabled") == false || settings.Get("subconsciousEnabled") == false || lane.Get("enabled") != true {
		return false, nil
	}
	if scope.Has("topic") {
		topic, err := h.thinkingQuery(ctx, user, "topic", j.New("command", "read", "directory", filepath.Join(h.root, "subconscious-topics"), "name", scope.Get("topic")))
		if err != nil || topic == nil {
			return false, err
		}
	}
	busy, err = h.autonomyBusy(ctx, scope, float64(conversationTime(ctx).UnixMilli()))
	if err != nil || busy {
		return false, err
	}
	previous, err := h.thinkingQuery(ctx, user, "schedule", j.New("command", "read", "directory", filepath.Join(h.root, "users", user), "scope", scope))
	if err != nil {
		return false, err
	}
	if objectValue(previous).Get("cycle") != nil {
		return false, errors.New("An autonomy cycle is already in progress")
	}
	runtimeData, err := storage.ReadRegularFile(filepath.Join(h.appRoot, "data/runtime.json"))
	if err != nil {
		return false, err
	}
	runtime, err := j.Decode(runtimeData)
	if err != nil {
		return false, err
	}
	fields := scope.Copy().Merge(j.New("now", now, "lastCompletedAt", objectValue(previous).Get("completedAt"), "topicArchiveDays", objectValue(objectValue(runtime).Get("autonomy")).Get("topicArchiveDays"), "command", "prepare"))
	if _, err = h.thinkingQuery(ctx, user, "session", fields); err != nil {
		return false, err
	}
	fields.Set("command", "ensure")
	session, err := h.thinkingQuery(ctx, user, "session", fields)
	if err != nil {
		return false, err
	}
	id := uuid()
	frame := j.New("domain", "thinking-runtime", "kind", "autonomy", "callId", "autonomy:"+id, "user", user, "sessionId", session, "runId", id, "phase", "autonomy-begin", "scope", scope, "startedAt", now, "prompt", prompt)
	_ = h.activity.delivered(ctx, h.activity.emit(j.New("type", "autonomy.started", "kind", kind, "scope", "autonomy", "userId", user, "topic", scope.Get("topic")), true))
	err = h.runThinking(ctx, frame)
	event := j.New("type", "autonomy.finished", "kind", kind, "scope", "autonomy", "userId", user, "topic", scope.Get("topic"))
	if err != nil {
		event.Set("type", "autonomy.error")
		event.Set("error", err.Error())
	}
	_ = h.activity.delivered(ctx, h.activity.emit(event, true))
	return true, err
}
