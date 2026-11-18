package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) thinkingFields(user string) *j.Object {
	return j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "now", float64(time.Now().UnixMilli()))
}

// The conversation owner keeps the existing formats and positive observations;
// native services never open a second writer or maintain another work ledger.
func (h *Handler) thinkingQuery(ctx context.Context, user, action string, fields *j.Object) (any, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	value, err := h.conversationState(action, h.thinkingFields(user).Merge(j.New("now", float64(conversationTime(ctx).UnixMilli()))).Merge(fields))
	if err != nil {
		return nil, err
	}
	if err = h.rememberObservations(ctx); err != nil {
		return nil, err
	}
	return value, nil
}

func (h *Handler) thinkingUsers(ctx context.Context) ([]string, error) {
	if h.executionProfiles == nil {
		return []string{h.defaultUser}, nil
	}
	profiles, err := h.executionProfiles(ctx)
	if err != nil {
		return nil, err
	}
	users := []string{}
	for _, profile := range profiles {
		user, err := h.userID(stringValue(profile))
		if err != nil {
			return nil, err
		}
		users = append(users, user)
	}
	return users, nil
}

// Quiet periods include physical history, as the predecessor does. Retained
// summaries also keep an unavailable known profile from disappearing as idle.
func (h *Handler) historyUsers(ctx context.Context) ([]string, error) {
	value, err := h.automationNative(j.New("op", "userIds", "usersDirectory", filepath.Join(h.root, "users"), "defaultUserId", h.defaultUser))
	if err != nil {
		return nil, err
	}
	users := []string{}
	for _, v := range values(value) {
		users = append(users, stringValue(v))
	}
	for _, directory := range objectValue(h.conversations.SummaryCheckpoint().Get("records")).Keys() {
		user := filepath.Base(filepath.Dir(directory))
		if directory != filepath.Join(h.root, "users", user, "chats") {
			continue
		}
		found := false
		for _, known := range users {
			found = found || known == user
		}
		if !found {
			users = append(users, user)
		}
	}
	return users, nil
}

// Agent facts come from their native lifetime. History includes terminal empty
// and failed runs, so finishing without an assistant message still starts rest.
func (h *Handler) agentBusyState(ctx context.Context, now, idle float64) (*j.Object, error) {
	users, err := h.historyUsers(ctx)
	if err != nil {
		return nil, err
	}
	var latest any
	for _, user := range users {
		rows, err := h.thinkingQuery(ctx, user, "application", j.New("command", "store-sessions", "requireKnown", true))
		if err != nil {
			return nil, err
		}
		for _, v := range values(rows) {
			row := objectValue(v)
			if row.Get("id") == "system_notifications" {
				continue
			}
			meta, _ := j.Decode([]byte(stringValue(row.Get("meta"))))
			if conversations.ContextMetadata(objectValue(meta)).Get("internal") == true {
				continue
			}
			if row.Get("history_error") != nil {
				return nil, errors.New(stringValue(row.Get("history_error")))
			}
			chat, err := h.contextDocument(h.thinkingFields(user).Merge(j.New("sessionId", row.Get("id"))))
			if err != nil {
				return nil, err
			}
			record := func(v any) {
				if n, ok := v.(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) && (latest == nil || n > contextNumber(latest)) {
					latest = n
				}
			}
			for _, m := range values(chat.Get("messages")) {
				message := objectValue(m)
				record(message.Get("created_at"))
				record(message.Get("finalized_at"))
			}
			for _, v := range objectValue(objectValue(chat.Get("state")).Get("runs")).Values() {
				run := objectValue(v)
				switch run.Get("status") {
				case "done", "error", "cancelled", "interrupted":
					record(run.Get("updatedAt"))
				}
			}
		}
	}
	remaining := float64(0)
	var until any
	if latest != nil {
		remaining = math.Max(0, contextNumber(latest)+math.Max(0, idle)-now)
		if remaining > 0 {
			until = contextNumber(latest) + math.Max(0, idle)
		}
	}
	active := h.nativeAgentWork()
	busy := remaining > 0
	for _, v := range active {
		busy = busy || objectValue(v).Get("kind") != "inner"
	}
	return j.New("busy", busy, "active", active, "recentChat", j.New("latestMessageAt", latest, "busyUntil", until, "remainingMs", remaining)), nil
}

func (h *Handler) thinkingFrames(ctx context.Context, kind string) ([]*j.Object, error) {
	value, err := h.callback(ctx, "domainObservations", h.defaultUser, nil)
	if err != nil {
		return nil, err
	}
	active, ok := objectValue(value).Get("active").([]any)
	if !ok {
		return nil, errors.New("Background work observations are unavailable")
	}
	frames := []*j.Object{}
	for _, v := range active {
		frame := objectValue(v)
		if frame.Get("domain") == "thinking-runtime" && frame.Get("kind") == kind {
			frames = append(frames, objectValue(j.Clone(frame)))
		}
	}
	return frames, nil
}

func (h *Handler) retainBackground(ctx context.Context, frame *j.Object) error {
	if err := h.rememberObservations(ctx); err != nil {
		return err
	}
	_, err := h.callback(ctx, "domainObservations", stringValue(frame.Get("user")), j.New("pending", frame, "ackOnly", true))
	return err
}

// Admission and completion use the ordinary chat owner. A frozen preparation
// stays in its existing opaque continuation until all local publication settles.
func (h *Handler) runThinking(ctx context.Context, frame *j.Object) error {
	user, id := stringValue(frame.Get("user")), stringValue(frame.Get("runId"))
	if err := h.retainBackground(ctx, frame); err != nil {
		return err
	}
	if frame.Get("phase") == "autonomy-begin" {
		_, err := h.thinkingQuery(ctx, user, "schedule", j.New("command", "begin", "directory", filepath.Join(h.root, "users", user), "scope", frame.Get("scope"), "runId", id, "now", frame.Get("startedAt")))
		if err != nil {
			return err
		}
		frame.Set("phase", "autonomy-append")
		if err := h.retainBackground(ctx, frame); err != nil {
			return err
		}
	}
	if frame.Get("phase") == "autonomy-append" {
		fields := h.thinkingFields(user).Merge(j.New("sessionId", frame.Get("sessionId"), "role", "user", "content", frame.Get("prompt"), "requestId", "autonomy:"+id))
		if _, err := h.conversationMutation(ctx, user, fields, "append"); err != nil {
			return err
		}
		chat, err := h.contextDocument(fields)
		if err != nil {
			return err
		}
		messages := []any{}
		for _, v := range values(chat.Get("messages")) {
			m := objectValue(v)
			messages = append(messages, j.New("id", m.Get("id"), "role", m.Get("role"), "content", m.Get("content")))
		}
		frame.Set("body", j.New("sessionId", frame.Get("sessionId"), "messages", messages))
		frame.Del("prompt")
		frame.Set("phase", "start")
		if err := h.retainBackground(ctx, frame); err != nil {
			return err
		}
	}
	if frame.Get("phase") == "start" {
		if frame.Get("kind") == "thought" {
			if _, err := h.thinkingQuery(ctx, user, "thought", j.New("command", "update", "id", frame.Get("sessionId"), "patch", j.New("lastRunId", id))); err != nil {
				return err
			}
		}
		if _, err := h.startThinkingChat(ctx, user, id, objectValue(frame.Get("body"))); err != nil {
			return err
		}
		frame.Set("phase", "wait")
		if err := h.retainBackground(ctx, frame); err != nil {
			return err
		}
	}
	if frame.Get("phase") == "wait" {
		if _, err := h.startThinkingChat(ctx, user, id, objectValue(frame.Get("body"))); err != nil {
			return err
		}
		if err := h.waitChatRun(ctx, user, id); err != nil {
			return err
		}
		state, err := h.liveRuns.Snapshot(user, id)
		if err != nil {
			return err
		}
		if state == nil || state.Get("status") == "running" {
			return errors.New("Accepted background run is not yet settled")
		}
		frame.Set("result", state.Copy())
		frame.Set("phase", "complete")
		if err := h.retainBackground(ctx, frame); err != nil {
			return err
		}
	}
	state := objectValue(frame.Get("result"))
	switch frame.Get("kind") {
	case "thought":
		_, err := h.thinkingQuery(ctx, user, "thought", j.New("command", "completion", "id", frame.Get("sessionId"), "previous", frame.Get("previous"), "runId", id, "status", state.Get("status"), "text", state.Get("assistantContent"), "hasTools", len(values(state.Get("toolParts"))) > 0))
		if err != nil {
			return err
		}
	case "autonomy":
		completed, err := h.autonomyCompleted(ctx, objectValue(frame.Get("scope")), frame)
		if err != nil {
			return err
		}
		if completed == nil {
			return errors.New("Accepted autonomy cycle still owns pending work")
		}
		settings, err := h.thinkingSettings(user)
		if err != nil {
			return err
		}
		lane := objectValue(objectValue(settings.Get("autonomy")).Get(stringValue(objectValue(frame.Get("scope")).Get("kind"))))
		_, err = h.thinkingQuery(ctx, user, "schedule", j.New("directory", filepath.Join(h.root, "users", user), "scope", frame.Get("scope"), "command", "complete", "intervalMs", lane.Get("intervalMs"), "expectedRunId", id, "now", completed))
		if err != nil {
			return err
		}
	}
	_, err := h.callback(ctx, "domainObservations", user, j.New("settled", frame.Get("callId"), "ackOnly", true))
	if err == nil && frame.Get("kind") == "autonomy" && state.Get("status") != "done" {
		message := stringValue(state.Get("error"))
		if message == "" {
			message = fmt.Sprintf("Scheduled chat ended with status '%s'", stringValue(state.Get("status")))
		}
		return errors.New(message)
	}
	return err
}

func (h *Handler) followUpTick(ctx context.Context) (time.Duration, error) {
	users, err := h.thinkingUsers(ctx)
	if err != nil {
		return time.Second, err
	}
	delay := time.Second
	for _, user := range users {
		value, err := h.thinkingQuery(ctx, user, "follow-up", j.New("command", "pending"))
		if err != nil {
			log.Printf("Follow-up scheduling deferred for %s: %v", user, err)
			continue
		}
		candidates := objectValue(value)
		for _, failure := range values(candidates.Get("errors")) {
			log.Printf("Follow-up deferred for %s: %s", user, j.Encode(failure))
		}
		for _, v := range values(candidates.Get("ids")) {
			session := stringValue(v)
			wait, err := h.runFollowUp(ctx, user, session)
			if err != nil {
				log.Printf("Follow-up deferred for %s/%s: %v", user, session, err)
				continue
			}
			if wait < delay {
				delay = wait
			}
		}
	}
	return delay, nil
}

func (h *Handler) runFollowUp(ctx context.Context, user, session string) (time.Duration, error) {
	fields := h.thinkingFields(user).Merge(j.New("sessionId", session))
	unlocked, err := h.conversationAccess(user, j.New("command", "list"))
	if err != nil {
		return time.Second, err
	}
	record, err := h.conversationRead(fields, "store-session")
	if err != nil {
		return time.Second, err
	}
	locked, err := h.conversationState("privacy", fields.Copy().Merge(j.New("command", "locked", "row", record, "unlocked", unlocked)))
	if err != nil {
		return time.Second, err
	}
	run, err := h.conversationRun(ctx, user, session)
	if err != nil {
		return time.Second, err
	}
	value, err := h.jobCall(user, "followUpPlan", j.New("sessionId", session, "locked", locked, "runStatus", run.Get("status")))
	if err != nil {
		return time.Second, err
	}
	plan := objectValue(value)
	if launch := objectValue(plan.Get("run")); launch != nil {
		_, err = h.startThinkingChat(ctx, user, stringValue(launch.Get("runId")), objectValue(launch.Get("body")))
	}
	return time.Duration(contextNumber(plan.Get("delay"))) * time.Millisecond, err
}

func (h *Handler) thoughtTick(ctx context.Context) (time.Duration, error) {
	frames, err := h.thinkingFrames(ctx, "thought")
	if err != nil {
		return time.Second, err
	}
	accepted := map[string]bool{}
	for _, frame := range frames {
		id := stringValue(frame.Get("sessionId"))
		accepted[id] = true
		if err := h.runThinking(ctx, frame); err != nil {
			if ctx.Err() != nil {
				return time.Second, err
			}
			log.Printf("Private thought %s retains its accepted continuation: %v", id, err)
			continue
		}
		return time.Second, nil
	}
	loaded := h.setting("clara", "load-device", nil)
	if loaded.Has("error") {
		return time.Second, errors.New(stringValue(loaded.Get("error")))
	}
	if objectValue(loaded.Get("result")).Get("subconsciousEnabled") == false {
		return time.Second, nil
	}
	value, err := h.thinkingQuery(ctx, "clara", "thought", j.New("command", "candidates"))
	if err != nil {
		return time.Second, err
	}
	for _, v := range values(value) {
		id := stringValue(v)
		if accepted[id] {
			continue
		}
		run, err := h.conversationRun(ctx, "clara", id)
		if err != nil {
			log.Printf("Private thought %s deferred; its work was preserved: %v", id, err)
			continue
		}
		pending, err := h.jobCall("clara", "thoughtPending", j.New("sessionId", id, "runStatus", run.Get("status")))
		if err != nil {
			log.Printf("Private thought %s pending work is unavailable: %v", id, err)
			continue
		}
		if pending == true {
			continue
		}
		state, err := h.thinkingQuery(ctx, "clara", "thought", j.New("command", "state", "id", id))
		if err != nil {
			log.Printf("Private thought %s state is unavailable: %v", id, err)
			continue
		}
		previous := objectValue(state)
		source := objectValue(previous.Get("source"))
		sourceUser, err := h.userID(stringValue(source.Get("userId")))
		if err != nil {
			log.Printf("Private thought %s source needs repair: %v", id, err)
			continue
		}
		value, err := h.thinkingQuery(ctx, "clara", "thought", j.New("command", "prepare", "id", id, "observedSource", source, "observedRunId", previous.Get("lastRunId"), "sourceDirectory", filepath.Join(h.root, "users", sourceUser, "chats")))
		if err != nil {
			log.Printf("Private thought %s preparation deferred; its work was preserved: %v", id, err)
			continue
		}
		prepared := objectValue(value)
		if prepared == nil {
			continue
		}
		runID := uuid()
		frame := j.New("domain", "thinking-runtime", "kind", "thought", "callId", "thought:"+runID, "user", "clara", "sessionId", id, "runId", runID, "phase", "start", "previous", prepared.Get("previous"), "body", prepared.Without("previous").Merge(j.New("sessionId", id)))
		if err := h.runThinking(ctx, frame); err != nil {
			if ctx.Err() != nil {
				return time.Second, err
			}
			log.Printf("Private thought %s retains its accepted continuation: %v", id, err)
			continue
		}
		return time.Second, nil
	}
	return time.Second, nil
}

func (h *Handler) autonomyCompleted(ctx context.Context, scope, cycle *j.Object) (any, error) {
	user := stringValue(scope.Get("userId"))
	fields := scope.Copy().Merge(j.New("command", "current"))
	session, err := h.thinkingQuery(ctx, user, "session", fields)
	if err != nil {
		return nil, err
	}
	run, err := h.conversationRun(ctx, user, stringValue(session))
	if err != nil {
		return nil, err
	}
	return h.jobCall(user, "autonomyComplete", j.New("sessionId", session, "runStatus", run.Get("status"), "startedAt", cycle.Get("startedAt")))
}
