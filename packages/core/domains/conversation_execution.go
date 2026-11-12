package domains

import (
	"context"
	"errors"
	"log"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) conversationRun(ctx context.Context, user, session string) (*j.Object, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	if err := h.bindConversationExecution(ctx); err != nil {
		return nil, err
	}
	for {
		run, err := h.liveRuns.Lookup(user, session, "")
		var pending *conversations.JobStorageError
		if !errors.As(err, &pending) {
			return run, err
		}
		// The canonical registration already owns this conversation. Wait for
		// its first retained observation before answering retries or steering.
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
}

// Capture the exact run before editing history. A later cancellation must never
// select a replacement run that accepted newer input in the same conversation.
func (h *Handler) conversationStopTarget(user, session string, includeRunJobs bool) (*j.Object, error) {
	if err := h.restoreObservations(h.done); err != nil {
		return nil, err
	}
	if err := h.bindConversationExecution(h.done); err != nil {
		return nil, err
	}
	run, err := h.selectLiveChat(user, session, "", true)
	if err != nil {
		return nil, err
	}
	jobs, err := h.jobCall(user, "sessionJobs", session)
	if err != nil {
		return nil, err
	}
	var runID any
	if includeRunJobs || run.Get("status") == "running" {
		runID = run.Get("id")
	}
	ids := []any{}
	for _, value := range values(jobs) {
		job := objectValue(value)
		if !executionTerminal(job) && (includeRunJobs || runID == nil || objectValue(job.Get("owner")).Get("runId") != runID) {
			ids = append(ids, job.Get("id"))
		}
	}
	return j.New("runId", runID, "jobs", ids), nil
}

// Reads and cancellation concern the surviving Go lifetime. Replacing its
// physical observer can wait for native inference; cancellation must reach that
// same inference before waiting for a transport handoff.
func (h *Handler) bindConversationExecution(ctx context.Context) error {
	h.executionMu.Lock()
	x := h.execution
	h.executionMu.Unlock()
	if x != nil {
		return h.bindLiveExecution(ctx, x)
	}
	h.liveHostMu.Lock()
	defer h.liveHostMu.Unlock()
	if h.chatBound != "" {
		return nil
	}
	return h.bindNativeChatRuns(ctx)
}

// Deletion reserves the conversation before entering here. Stop its accepted
// jobs and wait for the native model and lease cleanup, including a recent run
// whose terminal event was published before its cleanup finished.
func (h *Handler) stopConversationExecution(ctx context.Context, user, session string) error {
	for {
		target, err := h.conversationStopTarget(user, session, true)
		if err != nil {
			return err
		}
		if len(values(target.Get("jobs"))) > 0 {
			h.executionMu.Lock()
			missing := h.execution == nil
			h.executionMu.Unlock()
			if missing {
				if _, err := h.bindChatExecution(ctx, user, j.New()); err != nil {
					return err
				}
			}
		}
		if err := h.abortConversationTarget(ctx, user, session, target, true); err != nil {
			return err
		}
		if err := h.cancelConversationJobs(ctx, user, values(target.Get("jobs"))); err != nil {
			return err
		}
		if id := stringValue(target.Get("runId")); id != "" {
			if err := h.waitChatRun(ctx, user, id); err != nil {
				return err
			}
		}
		// Older terminal runs may still be releasing their MCP leases even
		// after a newer reply starts or their reconnect replay has expired.
		if err := h.waitChatSession(ctx, user, session); err != nil {
			return err
		}
		jobs, err := h.jobCall(user, "sessionJobs", session)
		if err != nil {
			return err
		}
		pending := false
		for _, value := range values(jobs) {
			pending = pending || !executionTerminal(objectValue(value))
		}
		if !pending {
			return nil
		}
	}
}

func (h *Handler) abortConversationTarget(ctx context.Context, user, session string, target *j.Object, cleared bool) error {
	id := stringValue(target.Get("runId"))
	if id == "" {
		return nil
	}
	run, err := h.liveRuns.Snapshot(user, id)
	if err != nil || run.Get("sessionId") != session {
		return err
	}
	commands := []string{"abort"}
	if cleared {
		commands = []string{"history-cleared", "abort"}
	}
	for _, command := range commands {
		reply := h.liveRuns.Call(ctx, j.New("command", command, "userId", user, "id", id))
		if reply.Has("error") {
			return conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
		}
		if command == "abort" && reply.Get("value") == true && !cleared {
			go h.cancelLiveRunJobs(user, id)
		}
	}
	return nil
}

// Clearing acknowledges the history edit and durable cancellation intents,
// without waiting for an uninterruptible effect to return. The existing job
// owner settles those exact jobs; retries never select a replacement run.
func (h *Handler) clearConversationExecution(ctx context.Context, user, session string, target *j.Object) error {
	if err := h.abortConversationTarget(ctx, user, session, target, true); err != nil {
		return err
	}
	ids := append([]any{}, values(target.Get("jobs"))...)
	if run := stringValue(target.Get("runId")); run != "" {
		jobs, err := h.jobCall(user, "sessionJobs", session)
		if err != nil {
			return err
		}
		for _, value := range values(jobs) {
			job := objectValue(value)
			if !executionTerminal(job) && objectValue(job.Get("owner")).Get("runId") == run {
				ids = append(ids, job.Get("id"))
			}
		}
	}
	pending := []any{}
	for _, id := range ids {
		job, err := h.jobCall(user, "getMetadata", id)
		if err != nil {
			return err
		}
		if job == nil || executionTerminal(objectValue(job)) {
			continue
		}
		if objectValue(job).Get("cancelRequested") != true {
			if _, err := h.jobCall(user, "requestCancellation", id); err != nil {
				return err
			}
		}
		pending = append(pending, id)
	}
	ids = pending
	if len(ids) > 0 {
		go func() {
			for h.done.Err() == nil {
				if err := h.cancelConversationJobs(h.done, user, ids); err == nil {
					return
				} else {
					log.Printf("Conversation job cancellation will retry: %v", err)
				}
				if executionPause(h.done, 250*time.Millisecond, nil) != nil {
					return
				}
			}
		}()
	}
	return nil
}

// All cancellations use the existing execution owner. No callback may open a
// second job host, and an unavailable owner cannot mean the work has settled.
func (h *Handler) cancelConversationJobs(ctx context.Context, user string, ids []any) error {
	if len(ids) == 0 {
		return nil
	}
	h.executionMu.Lock()
	x := h.execution
	h.executionMu.Unlock()
	if x == nil {
		return conversations.JobStorageUnavailable("Tool execution owner is unavailable")
	}
	profile, err := x.profile(user)
	if err != nil {
		return err
	}
	completed := make(chan error, len(ids))
	for _, value := range ids {
		go func() {
			// Canonical retirement can race this retained cancellation. Missing
			// known unfinished storage reports an error here, never nil.
			current, err := x.jobCall(user, "getMetadata", value)
			if err != nil || current == nil {
				completed <- err
				return
			}
			job, err := profile.Cancel(ctx, stringValue(value))
			if err == nil && !executionTerminal(job) {
				_, err = profile.Wait(ctx, stringValue(value))
			}
			completed <- err
		}()
	}
	failures := []error{}
	for range ids {
		if err := <-completed; err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
