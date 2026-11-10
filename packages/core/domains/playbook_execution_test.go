package domains

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCompletedPlaybookCompactsItsCursorWithoutLosingReplayBinding(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");const child=require("node:child_process").spawnSync("/bin/printf",["Original accepted output α🐾"],{encoding:"utf8"});if(child.error||child.status!==0)throw child.error||new Error("Controlled child failed");await finish({ok:true,text:child.stdout});`)
	admitted := h.playbookApplication(t.Context(), j.New("domain", "playbook-application", "command", "start", "user", "user-1", "callId", "original-admission",
		"request", j.New("playbookId", "native-queue", "runId", "compact-run", "triggeringUserId", "user-1", "body", j.New())))
	if admitted.Has("error") {
		t.Fatal(string(j.Encode(admitted)))
	}
	waitManualWork(t, provider, "compact-run")
	// Quiescence proves the terminal checkpoint and every action acknowledgement
	// completed before inspecting or retiring the original live registration.
	if reply := h.playbookQueueCall(t.Context(), j.New("command", "drain")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	var frame *j.Object
	for _, value := range values(provider.observations.observe(nil).Get("active")) {
		candidate := objectValue(value)
		if candidate.Get("domain") == "playbook-execution" && candidate.Get("runId") == "compact-run" {
			frame = candidate
		}
	}
	if frame == nil || objectValue(frame.Get("completed")).Get("status") != "done" || frame.Get("request") == nil {
		t.Fatal("terminal request binding was discarded", string(j.Encode(frame)))
	}
	for _, field := range []string{"cursor", "prepared", "runtime", "recordOutcome", "recordSequence", "terminal"} {
		if frame.Has(field) {
			t.Fatal("completed run still retains execution-only state", field)
		}
	}
	before, err := provider.runtime.Read("listPlaybookRunEvents", "compact-run")
	if err != nil {
		t.Fatal(err)
	}
	host := stringValue(frame.Get("executionHost"))
	h.expirePlaybookInvocation(host, "compact-run")
	if err := os.WriteFile(filepath.Join(directory, "playbook.js"), []byte(`require("node:fs").appendFileSync(playbook.dir+"/accepted","duplicate");throw new Error("Must not evaluate repaired source again");`), 0600); err != nil {
		t.Fatal(err)
	}
	if replay := h.playbookExecution(t.Context(), frame.Copy()); replay.Get("result") != "done" {
		t.Fatal("expired live replay lost its accepted completion", string(j.Encode(replay)))
	}
	after, err := provider.runtime.Read("listPlaybookRunEvents", "compact-run")
	if err != nil || !j.DeepEqual(before, after) {
		t.Fatal("completed replay published another run or event", err)
	}
	output, err := provider.runtime.Read("getPlaybookRunOutput", "compact-run")
	if err != nil || !strings.Contains(stringValue(objectValue(output).Get("output")), "Original accepted output α🐾") {
		t.Fatal("compaction discarded canonical useful output", err, string(j.Encode(output)))
	}
	h.expirePlaybookInvocation(host, "compact-run")
	changed := objectValue(j.Clone(frame))
	objectValue(changed.Get("request")).Set("initialOutputs", j.New("different", true))
	if reply := h.playbookExecution(t.Context(), changed); !reply.Has("error") || !strings.Contains(stringValue(reply.Get("error")), "original invocation") {
		t.Fatal("compaction let a different request reuse the original identity", string(j.Encode(reply)))
	}
	if reply := h.playbookExecution(t.Context(), frame.Copy()); reply.Get("result") != "done" {
		t.Fatal("a rejected request poisoned the original accepted replay", string(j.Encode(reply)))
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("expired completion repeated an accepted file effect", err, string(data))
	}
	if calls := provider.calls.inventory("user-1"); len(calls) != 0 {
		t.Fatal("completed replay allocated another physical invocation", string(j.Encode(calls)))
	}
}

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
