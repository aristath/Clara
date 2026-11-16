package domains

import (
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeExecutionPauseResumesOnlyItsOwnerAndPreservesIndependentAdmission(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, "await finish({ok:true})")
	call := func(command, host string) *j.Object {
		return h.playbookQueueCall(t.Context(), j.New("command", command, "executionHost", host))
	}
	if reply := call("drain", "stale"); !reply.Has("error") || h.executionDraining.Load() {
		t.Fatal("Stale owner paused the application", reply)
	}
	if reply := call("drain", provider.id); reply.Has("error") {
		t.Fatal(reply)
	}
	original := h.playbookQueue
	if !h.executionDraining.Load() {
		t.Fatal("Native pause did not close public roots")
	}
	if reply := nativePlaybookRequest(t, h, "POST", "/api/chat", "{", "user-1", false); reply.Code != 503 {
		t.Fatal(reply.Code, reply.Body.String())
	}
	if reply := call("resume", "stale"); !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("Stale owner resumed admission", reply)
	}
	h.liveRuns.Call(t.Context(), j.New("command", "stop-admission"))
	if reply := call("resume", provider.id); reply.Has("error") {
		t.Fatal(reply)
	}
	if h.executionDraining.Load() || h.playbookQueue == original || h.chatQueueCheckpoint().Get("enabled") != true {
		t.Fatal("Native resume did not restore its dispatchers")
	}
	if reply := h.liveRuns.Call(t.Context(), j.New("command", "create", "id", "must-stay-paused", "userId", "user-1")); !reply.Has("error") {
		t.Fatal("Resume cleared an independent admission pause", reply)
	}
	h.liveRuns.Call(t.Context(), j.New("command", "start-admission"))
	if reply := nativePlaybookRequest(t, h, "POST", "/api/chat", "{", "user-1", false); reply.Code != 400 {
		t.Fatal("Resumed admission did not reach validation", reply.Code, reply.Body.String())
	}
	if reply := call("resume", provider.id); reply.Has("error") {
		t.Fatal("Resume was not idempotent", reply)
	}
	if reply := call("drain", ""); reply.Has("error") {
		t.Fatal(reply)
	}
	if reply := call("resume", provider.id); !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("Native resume reversed application shutdown", reply)
	}
}

func TestNativeExecutionResumeCannotReopenClosingCore(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, "await finish({ok:true})")
	h.executionClosing.Store(true)
	h.executionDraining.Store(true)
	h.executionDrainHost = provider.id
	if reply := h.resumeExecution(t.Context(), j.New("executionHost", provider.id)); !reply.Has("error") || !h.executionDraining.Load() {
		t.Fatal("Closing Core reopened", reply)
	}
}
