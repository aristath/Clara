package domains

import (
	"context"
	"errors"
	"net/http"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookFinishedReplayRepairsAcceptedActionRetirement(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("finished replay dispatched a model") })
	physical := h.effect
	acknowledged := 0
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "jobProvider" && q.Get("command") == "ack" {
			if q.Get("id") != "accepted-physical" {
				t.Error("uncertain or foreign action receipt was retired", q.Get("id"))
			}
			acknowledged++
			return j.New("host", "physical", "status", "missing"), nil
		}
		return physical(ctx, action, user, args)
	}
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range []*j.Object{
		j.New("domain", "playbook-action", "user", "user-1", "callId", "root:action:accepted", "completed", j.New("value", ""), "physical", j.New("id", "accepted-physical", "receipt", "accepted")),
		j.New("domain", "playbook-action", "user", "user-1", "callId", "root:action:uncertain", "physical", j.New("id", "uncertain", "receipt", "unknown")),
		j.New("domain", "playbook-action", "user", "user-1", "callId", "other:action:accepted", "completed", j.New("value", "other"), "physical", j.New("id", "other", "receipt", "other")),
		j.New("domain", "playbook-action", "user", "user-1", "callId", "root:action:failed", "completed", j.New("value", "retained", "error", ""), "physical", j.New("id", "failed", "receipt", "failed")),
		j.New("domain", "playbook-action", "user", "user-1", "callId", "root:action:malformed", "completed", "unrecognized", "physical", j.New("id", "malformed", "receipt", "malformed")),
		j.New("domain", "playbook-action", "user", "another", "callId", "root:action:wrong-user", "completed", j.New("value", "another"), "physical", j.New("id", "wrong-user", "receipt", "wrong-user")),
	} {
		if err := x.retainInvocationFrame(t.Context(), "user-1", frame); err != nil {
			t.Fatal(err)
		}
	}
	p := &playbookPump{x: x, user: "user-1", frame: j.New("callId", "root", "completed", j.New("status", "done"))}
	for range 2 {
		status, err := p.runNative(t.Context(), j.New())
		if err != nil || status != "done" || acknowledged != 1 {
			t.Fatalf("finished replay failed to repair receipt retirement: %v status=%s acknowledgements=%d", err, status, acknowledged)
		}
	}
	value, err := h.callback(t.Context(), "domainObservations", "user-1", nil)
	if err != nil || len(values(objectValue(value).Get("active"))) != 5 {
		t.Fatal("uncertain/foreign observations were lost", value, err)
	}
}

func TestNativePlaybookCancellationRestoresTheMirroredChildAbort(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("cancellation invoked a model") })
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	// This is the surviving transport snapshot after an accepted child abort.
	h.playbookStreamCall(j.New("host", "physical", "id", "child", "command", "get", "stream", j.New("generation", "original", "status", "running", "aborted", true)))
	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	run := &nativePlaybookRun{id: "child-invocation", user: "user-1", host: "physical", stream: "child", x: x, context: ctx, cancel: cancel}
	if err := h.restorePlaybookCancellation(run); err != nil || !errors.Is(context.Cause(ctx), context.Canceled) {
		t.Fatal("accepted nested cancellation was forgotten", err, context.Cause(ctx))
	}
}
