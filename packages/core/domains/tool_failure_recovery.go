package domains

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) toolOriginRecord(user, id string) (*j.Object, error) {
	if id == "" {
		return nil, nil
	}
	reply := h.liveViewRead(user, j.New("command", "record", "id", id, "includeInternal", true))
	if reply.Get("error") != nil {
		if reply.Get("storage") == true {
			return nil, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
		}
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return objectValue(reply.Get("result")), nil
}

// Gather exact live facts outside the canonical writer lock. Canonical event,
// history and privacy decisions remain in the shared conversation/job owner.
func (h *Handler) toolFailureFields(user, session string) (*j.Object, error) {
	fields := j.New("command", "failure-origins", "directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", session, "now", float64(time.Now().UnixMilli()))
	value, err := h.jobCall(user, "toolContext", fields)
	if err != nil {
		return nil, err
	}
	live := []any{}
	for _, value := range values(value) {
		origin := objectValue(value)
		var run *j.Object
		if id := stringValue(origin.Get("runId")); id != "" {
			run, err = h.liveRuns.Snapshot(user, id)
			if err != nil {
				return nil, err
			}
		}
		history, err := h.toolOriginRecord(user, stringValue(origin.Get("runId")))
		if err != nil {
			return nil, err
		}
		fact := origin.Copy().Merge(j.New("run", run, "history", nil))
		if history != nil {
			fact.Set("history", history)
		}
		live = append(live, fact)
	}
	fields.Set("live", live)
	return fields, nil
}

func (h *Handler) toolFailureRecovery(ctx context.Context, input *j.Object) (reply *j.Object) {
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if input.Get("op") == "attachments" {
		return j.New("result", h.foregroundToolAttachments(ctx, user, values(input.Get("refs"))), "media", h.mediaCheckpoint(), "conversation", h.conversations.Checkpoint())
	}
	if err := h.restoreObservations(ctx); err != nil {
		return fileReply(nil, err)
	}
	defer func() { reply.Set("conversation", h.conversations.Checkpoint()) }()
	if _, err := h.sourceRoot(objectValue(input.Get("source"))); err != nil {
		return fileReply(nil, err)
	}
	if input.Get("op") == "dispatch" {
		return fileReply(nil, h.dispatchToolFailures(ctx, user))
	}
	if input.Get("op") != "events" {
		return fileReply(nil, errors.New("Unknown result recovery operation"))
	}
	fields, err := h.toolFailureFields(user, stringValue(input.Get("sessionId")))
	var value any
	if err == nil {
		value, err = h.jobCall(user, "toolContext", fields.Copy().Merge(j.New("command", "failure-active")))
	}
	if err != nil {
		reply := fileReply(nil, err)
		var unavailable *conversations.JobStorageError
		if errors.As(err, &unavailable) {
			reply.Set("storage", true)
		}
		return reply
	}
	events := values(value)
	if input.Has("ids") {
		events = slices.DeleteFunc(events, func(value any) bool { return !slices.Contains(values(input.Get("ids")), objectValue(value).Get("id")) })
	}
	return j.New("result", events)
}

func (h *Handler) dispatchToolFailures(ctx context.Context, user string) error {
	fields, err := h.toolFailureFields(user, "")
	if err != nil {
		return err
	}
	if len(values(fields.Get("live"))) == 0 {
		return nil
	}
	if _, err := h.chatExecutionOwner(ctx, user, j.New()); err != nil {
		return err
	}
	fields, err = h.toolFailureFields(user, "")
	if err != nil {
		return err
	}
	live, err := h.liveRuns.Running(user)
	if err != nil {
		return err
	}
	sessions := []any{}
	for _, value := range live {
		run := objectValue(value)
		if run.Get("sessionId") != "" && run.Get("sessionId") != nil {
			sessions = append(sessions, run.Get("sessionId"))
		}
	}
	unlocked, err := h.conversationAccess(user, j.New("command", "list"))
	if err != nil {
		return err
	}
	plans, err := h.jobCall(user, "toolContext", fields.Copy().Merge(j.New("command", "failure-plan", "runningSessions", sessions, "unlocked", unlocked)))
	if err != nil {
		return err
	}
	if len(values(plans)) == 0 {
		return nil
	}
	var first error
	for _, value := range values(plans) {
		_, err := h.startPersistentChat(ctx, user, "", objectValue(value))
		var busy *conversations.RunAdmissionError
		if err != nil && !errors.As(err, &busy) && first == nil {
			first = err
		}
	}
	return first
}
