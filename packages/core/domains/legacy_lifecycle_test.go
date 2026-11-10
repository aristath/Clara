package domains

import (
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"sync/atomic"
	"testing"
	"time"
)

func TestLegacyReplacementRestoresDrainedSupervisorsAndRejectsStaleHelper(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, "await finish({ok:true})")
	var unavailable atomic.Bool
	var state atomic.Pointer[j.Object]
	state.Store(j.New("host", "old", "ready", true))
	provider.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "legacy-lifecycle" {
			if unavailable.Load() {
				return nil, errors.New("helper offline")
			}
			return state.Load(), nil
		}
		return j.New(), nil
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	call := func(command, host string) *j.Object {
		return h.playbookQueueCall(ctx, j.New("command", command, "helperHost", host))
	}
	if reply := call("resume-helper", "old"); reply.Has("error") {
		t.Fatal(reply)
	}

	h.stopChatQueue()
	state.Store(j.New("host", "old", "ready", false))
	if reply := call("drain", "old"); reply.Has("error") {
		t.Fatal(reply)
	}
	original := h.playbookQueue
	if !h.executionDraining.Load() {
		t.Fatal("old helper did not pause admission")
	}
	// A delayed startup from that same helper cannot reverse its shutdown.
	state.Store(j.New("host", "old", "ready", true))
	if reply := call("resume-helper", "old"); !reply.Has("error") {
		t.Fatal("same helper reopened its shutdown")
	}
	unavailable.Store(true)
	if reply := call("resume-helper", "new"); !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("unavailable helper reopened admission", reply)
	}
	unavailable.Store(false)
	state.Store(j.New("host", "new", "ready", false))
	if reply := call("resume-helper", "new"); !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("unready helper reopened admission", reply)
	}
	state.Store(j.New("host", "new", "ready", true))
	if reply := call("resume-helper", "new"); reply.Has("error") {
		t.Fatal(reply)
	}
	if h.executionDraining.Load() || h.playbookQueue == original || h.chatQueueCheckpoint().Get("enabled") != true {
		t.Fatal("replacement did not restore native supervisors")
	}
	if reply := nativePlaybookRequest(t, h, "POST", "/api/chat", "{", "user-1", false); reply.Code != 400 {
		t.Fatal("actual chat admission did not reach request validation", reply.Code, reply.Body.String())
	}
	if reply := call("drain", "old"); !reply.Has("error") || h.executionDraining.Load() {
		t.Fatal("stale helper paused its replacement", reply)
	}
	if reply := call("resume-helper", "new"); reply.Has("error") {
		t.Fatal("ready retry was not idempotent", reply)
	}
	h.liveRuns.Call(ctx, j.New("command", "stop-admission"))
	if reply := call("resume-helper", "new"); reply.Has("error") {
		t.Fatal(reply)
	}
	if reply := h.liveRuns.Call(ctx, j.New("command", "create", "id", "must-stay-paused", "userId", "user-1")); !reply.Has("error") {
		t.Fatal("helper startup cleared an independent admission pause", reply)
	}
	h.liveRuns.Call(ctx, j.New("command", "start-admission"))

	// An explicit application drain remains irreversible by helper startup.
	if reply := call("drain", ""); reply.Has("error") {
		t.Fatal(reply)
	}
	state.Store(j.New("host", "third", "ready", true))
	if reply := call("resume-helper", "third"); !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("helper reversed whole application drain", reply)
	}
}
func TestHelperReadinessCannotReopenClosingCore(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, "await finish({ok:true})")
	provider.effect = func(context.Context, string, string, any) (any, error) {
		return j.New("host", "ready", "ready", true), nil
	}
	h.executionClosing.Store(true)
	h.executionDraining.Store(true)
	h.executionDrainHost = "old"
	reply := h.resumeLegacyHelper(t.Context(), j.New("helperHost", "ready"))
	if !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("closing Core reopened", reply)
	}
}
