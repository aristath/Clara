package domains

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func conversationExecutionFixture(t *testing.T, h *Handler, user, session, id string) {
	t.Helper()
	directory := filepath.Join(h.root, "users", user, "chats")
	fields := j.New("directory", directory, "sessionId", session, "userId", user, "name", session)
	if _, err := h.conversationMutation(context.Background(), user, fields, "create"); err != nil {
		t.Fatal(err)
	}
	if reply := h.liveRuns.Call(context.Background(), j.New("command", "create", "userId", user, "sessionId", session, "id", id, "directory", directory)); reply.Has("error") {
		t.Fatal(reply)
	}
}

func TestConversationStopCapturesOnlyOriginalOwnedWork(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action != "domainObservations" && action != "conversationChanges" {
			t.Errorf("cancellation delegated policy to %s", action)
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	conversationExecutionFixture(t, h, "user-1", "chat", "original")
	conversationExecutionFixture(t, h, "user-1", "elsewhere", "elsewhere")
	conversationExecutionFixture(t, h, "user-2", "chat", "other-user")
	jobs := map[string]any{}
	for _, sample := range []struct{ call, user, session, run string }{
		{"current", "user-1", "chat", "original"},
		{"previous", "user-1", "chat", "previous"},
		{"other-chat", "user-1", "elsewhere", "elsewhere"},
		{"other-user", "user-2", "chat", "other-user"},
	} {
		job, err := h.jobCall(sample.user, "create", j.New("name", "read_file", "callId", sample.call, "args", j.New(), "owner", j.New("userId", sample.user, "sessionId", sample.session, "runId", sample.run, "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
		if err != nil {
			t.Fatal(err)
		}
		jobs[sample.call] = objectValue(job).Get("id")
	}
	target, err := h.conversationStopTarget("user-1", "chat", false)
	if err != nil || target.Get("runId") != "original" || !j.DeepEqual(target.Get("jobs"), []any{jobs["previous"]}) {
		t.Fatal("clear changed its original cancellation scope", target, err)
	}
	deleting, err := h.conversationStopTarget("user-1", "chat", true)
	if err != nil || len(values(deleting.Get("jobs"))) != 2 || !slices.Contains(values(deleting.Get("jobs")), jobs["current"]) || !slices.Contains(values(deleting.Get("jobs")), jobs["previous"]) {
		t.Fatal("delete omitted accepted session work", deleting, err)
	}
	if reply := h.liveRuns.Call(context.Background(), j.New("command", "finish", "userId", "user-1", "id", "original", "status", "done")); reply.Has("error") {
		t.Fatal(reply)
	}
	cleanup, err := h.conversationStopTarget("user-1", "chat", true)
	if err != nil || cleanup.Get("runId") != "original" {
		t.Fatal("deletion omitted a recent terminal run's unfinished cleanup", cleanup, err)
	}
	directory := filepath.Join(h.root, "users/user-1/chats")
	if reply := h.liveRuns.Call(context.Background(), j.New("command", "create", "userId", "user-1", "sessionId", "chat", "id", "newer", "directory", directory)); reply.Has("error") {
		t.Fatal(reply)
	}
	if err := h.abortConversationTarget(context.Background(), "user-1", "chat", target, true); err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct{ user, id string }{{"user-1", "newer"}, {"user-2", "other-user"}} {
		run, err := h.liveRuns.Snapshot(sample.user, sample.id)
		if err != nil || run.Get("aborted") == true || run.Get("status") != "running" {
			t.Fatal("delayed clear cancelled newer or foreign work", run, err)
		}
	}
}

func TestConversationStopDoesNotTreatMissingExecutionOwnerAsSettled(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	t.Cleanup(h.Close)
	if err := h.cancelConversationJobs(context.Background(), "user-1", []any{"accepted"}); err == nil {
		t.Fatal("unavailable execution became completed cancellation")
	}
	if err := h.cancelConversationJobs(context.Background(), "user-1", nil); err != nil {
		t.Fatal("verified empty work needs no execution host", err)
	}
	if _, err := h.jobCall("user-1", "create", j.New("name", "fixture", "callId", "accepted", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "original", "workspace", h.root), "resources", []any{}, "dependencies", []any{})); err != nil {
		t.Fatal(err)
	}
	if err := h.cancelLiveRunJobsOnce("user-1", "original"); err == nil {
		t.Fatal("run cancellation forgot accepted jobs while its execution owner was unavailable")
	}
	if err := h.cancelLiveRunJobsOnce("user-1", "unrelated"); err != nil {
		t.Fatal("verified unrelated run needs no execution host", err)
	}
}

func TestConversationMutationUsesNativeRunningStateAndRejectsUnobservedRuns(t *testing.T) {
	var failObservation atomic.Bool
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		switch action {
		case "conversationContext":
			// Legacy execution facts cannot override the native owner.
			return j.New("running", []any{"foreign"}), nil
		case "domainObservations":
			if failObservation.Load() {
				return nil, errors.New("observation unavailable")
			}
		case "conversationChanges":
		default:
			t.Errorf("native execution state delegated to %s", action)
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	conversationExecutionFixture(t, h, "user-1", "chat", "original")
	conversationExecutionFixture(t, h, "user-2", "foreign", "foreign-run")
	state, err := h.conversationSnapshot(context.Background(), "user-1")
	if err != nil || !j.DeepEqual(state.Get("runningSessions"), []any{"chat"}) {
		t.Fatal("native running/profile facts were replaced by callback data", state, err)
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "messages", []any{})
	_, err = h.conversationMutation(context.Background(), "user-1", fields, "replace")
	if err == nil || err.Error() != "Stop the active reply before editing this conversation" {
		t.Fatal("active native reply did not guard history replacement", err)
	}
	failObservation.Store(true)
	reply := h.liveRuns.Call(context.Background(), j.New("command", "create", "userId", "user-1", "id", "unobserved", "sessionId", ""))
	if reply.Get("storage") != true {
		t.Fatal("fixture did not withhold native observation", reply)
	}
	if _, err := h.conversationSnapshot(context.Background(), "user-1"); err == nil {
		t.Fatal("unobserved native work became an empty running snapshot")
	}
	failObservation.Store(false)
}

func TestConversationClearRetainsCancellationWithoutWaitingForAcceptedEffect(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action != "domainObservations" && action != "conversationChanges" {
			t.Errorf("native clear delegated execution to %s", action)
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	conversationExecutionFixture(t, h, "user-1", "chat", "original")
	started, released := make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { onceRelease(released) })
	x := &executionRuntime{handler: h, node: "conversation-fixture"}
	x.host = conversations.NewJobHost(&h.conversations, conversations.JobEffects{
		Execute: func(_ context.Context, job *j.Object) (any, error) {
			if job.Get("callId") == "accepted" {
				close(started)
				<-released // The physical provider returns useful work after abort.
			}
			return j.New("ok", true, "text", "Original accepted output"), nil
		},
	}, j.New(), 8)
	h.execution = x
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	request := j.New("name", "fixture", "args", j.New("accepted", true), "callId", "accepted", "owner", j.New("userId", "user-1", "runId", "original", "sessionId", "chat", "workspace", h.root), "resources", []any{"host:fixture"}, "dependencies", []any{})
	job, err := profile.Enqueue(request)
	if err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("accepted physical work did not start")
	}
	cleared := make(chan error, 1)
	go func() {
		value, err := h.conversationMutation(context.Background(), "user-1", j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "userId", "user-1", "sessionId", "chat"), "clear")
		if err == nil && value != true {
			err = errors.New("history was not cleared")
		}
		cleared <- err
	}()
	select {
	case err := <-cleared:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("clear waited for an uninterruptible physical action")
	}
	metadata, err := x.jobCall("user-1", "getMetadata", job.Get("id"))
	if err != nil || objectValue(metadata).Get("cancelRequested") != true || objectValue(metadata).Get("status") != "running" {
		t.Fatal("clear acknowledged without a durable cancellation intent", metadata, err)
	}
	run, err := h.liveRuns.Snapshot("user-1", "original")
	if err != nil || run.Get("aborted") != true || run.Get("historyCleared") != true {
		t.Fatal("native clear omitted its original run", run, err)
	}
	competitor, err := profile.Enqueue(request.Copy().Merge(j.New("callId", "competitor", "owner", j.New("userId", "user-1", "runId", "independent", "workspace", h.root))))
	if err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	metadata, err = x.jobCall("user-1", "getMetadata", competitor.Get("id"))
	if err != nil || objectValue(metadata).Get("status") != "queued" {
		t.Fatal("clear released an accepted physical resource before settlement", metadata, err)
	}
	onceRelease(released)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	settled, err := profile.Wait(ctx, stringValue(job.Get("id")))
	if err != nil || objectValue(settled.Get("result")).Get("text") != "Original accepted output" {
		t.Fatal("cancellation discarded accepted output", settled, err)
	}
	if _, err := profile.Wait(ctx, stringValue(competitor.Get("id"))); err != nil {
		t.Fatal("healthy queued work did not resume", err)
	}
}
