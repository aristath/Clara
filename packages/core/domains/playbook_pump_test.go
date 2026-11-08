package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	conversations "github.com/aristath/go-conversations"
	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

type playbookPumpFixture struct {
	pump               *playbookPump
	request            *j.Object
	call               func(string, ...any) any
	lost               bool
	starts             map[string]int
	retained           *j.Object
	operations         []any
	detachAfterReply   bool
	detachRecordMethod string
}

// The data adapter uses one actual runtime-files owner. No mock reimplements
// recordExecutionEvent, resume, status transitions or output publication.
func newPlaybookPumpFixture(t *testing.T, create bool) *playbookPumpFixture {
	t.Helper()
	root := t.TempDir()
	engine := playbooks.NewEngine()
	t.Cleanup(engine.Close)
	rawQuery := func(op string, fields ...any) *j.Object {
		request := j.New("directory", filepath.Join(root, "runtime"), "handle", "sole-data-owner", "op", op).Merge(j.New(fields...))
		wire, err := j.Decode(j.Encode(request))
		if err != nil {
			t.Fatal(err)
		}
		return engine.Execute(objectValue(wire))
	}
	query := func(op string, fields ...any) *j.Object {
		reply := rawQuery(op, fields...)
		if reply.Has("error") {
			t.Fatalf("store %s: %s", op, j.Encode(reply))
		}
		return reply
	}
	query("ensure")
	invoke := func(method string, args ...any) *j.Object {
		args = append([]any{}, args...)
		switch method {
		case "createPlaybookRun", "updatePlaybookRun", "appendPlaybookRunEvent", "recordExecutionEvent":
			args = append(args, float64(time.Now().UnixMilli()))
		}
		return rawQuery(method, "args", args)
	}
	call := func(method string, args ...any) any {
		reply := invoke(method, args...)
		if reply.Has("error") {
			t.Fatalf("store %s: %s", method, j.Encode(reply))
		}
		return reply.Get("value")
	}
	fixture := &playbookPumpFixture{call: call, starts: map[string]int{}}
	physical := map[string]*j.Object{}
	active := map[string]*j.Object{}
	var observationMu sync.Mutex
	h := New(root, "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		// The actual retained adapter is a JSON boundary, including numeric
		// normalization inside argument arrays.
		wire, err := j.Decode(j.Encode(args))
		if err != nil {
			return nil, err
		}
		q := objectValue(wire)
		if action == "domainObservations" {
			observationMu.Lock()
			if pending := objectValue(q.Get("pending")); pending != nil {
				fixture.retained = objectValue(j.Clone(pending))
				active[stringValue(pending.Get("callId"))] = objectValue(j.Clone(pending))
				record := objectValue(pending.Get("record"))
				matches := fixture.detachRecordMethod == ""
				for _, value := range values(record.Get("operations")) {
					matches = matches || objectValue(value).Get("method") == fixture.detachRecordMethod
				}
				if fixture.detachAfterReply && matches && record.Get("reply") != nil {
					fixture.detachAfterReply = false
					observationMu.Unlock()
					if err := fixture.pump.x.host.Detach(context.Background()); err != nil {
						return nil, err
					}
					return nil, errors.New("Core lost after raw data receipt reached the surviving host")
				}
			}
			delete(active, stringValue(q.Get("settled")))
			rows := []any{}
			for id, frame := range active {
				if lookup := stringValue(q.Get("lookupCall")); lookup == "" || lookup == id {
					rows = append(rows, j.Clone(frame))
				}
			}
			observationMu.Unlock()
			return j.New("active", rows), nil
		}
		if action != "jobProvider" || user != "user-1" {
			return nil, errors.New("unexpected provider")
		}
		id := stringValue(q.Get("id"))
		switch q.Get("command") {
		case "start":
			fixture.starts[id]++
			operations := values(objectValue(objectValue(q.Get("input")).Get("effect")).Get("operations"))
			query("begin")
			results := []any{}
			for _, value := range operations {
				op := objectValue(value)
				fixture.operations = append(fixture.operations, j.Clone(op))
				reply := invoke(stringValue(op.Get("method")), values(op.Get("args"))...)
				if reply.Has("error") {
					query("rollback")
					problem := objectValue(reply.Get("error"))
					physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "failure", j.New("message", problem.Get("message"), "storage", problem.Get("kind") != "domain", "outcomeUnknown", problem.Get("outcomeUnknown")))
					return physical[id].Copy(), nil
				}
				results = append(results, reply.Get("value"))
			}
			prepared := query("prepare", "id", uuid()).Get("value")
			query("commit", "prepared", prepared)
			physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", j.Clone(results))
			if fixture.lost {
				for _, value := range operations {
					op := objectValue(value)
					if op.Get("method") == "recordExecutionEvent" && objectValue(values(op.Get("args"))[1]).Get("type") == "node:complete" {
						fixture.lost = false
						return nil, errors.New("reply lost after canonical completion save")
					}
				}
			}
		case "ack":
			if q.Get("receipt") == id {
				delete(physical, id)
			}
		case "status":
		default:
			return nil, errors.New("unexpected operation")
		}
		if reply := physical[id]; reply != nil {
			return reply.Copy(), nil
		}
		return j.New("host", "physical", "status", "missing"), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	fixture.pump = &playbookPump{x: x, user: "user-1", frame: j.New("domain", "playbook-execution", "callId", "root-invocation", "runId", "run")}
	fixture.request = j.New("playbook", j.New("id", "example", "name", "Example", "cwd", root, "steps", []any{j.New("id", "step", "type", "prompt", "label", "Step", "config", j.New("prompt", "Question"))}),
		"settings", j.New("defaultModel", "fixture", "reasoningLevels", []any{"low", "high"}, "defaultReasoningEffort", "high"), "toolPermissionScope", j.New("profile", "playbooks"), "initialOutputs", j.New("source", j.New("accepted", true)))
	if create {
		query("begin")
		call("createPlaybookRun", j.New("id", "run", "playbookId", "example", "mode", "manual", "runAsUserId", "user-1", "triggeringUserId", "", "status", "queued", "inputs", j.New()))
		prepared := query("prepare", "id", uuid()).Get("value")
		query("commit", "prepared", prepared)
	}
	return fixture
}

func TestNativePlaybookPumpRestoresAcceptedDataBeforeAnotherOperation(t *testing.T) {
	fixture := newPlaybookPumpFixture(t, true)
	fixture.detachAfterReply = true
	_, err := fixture.pump.record(playbookRecord("appendPlaybookRunEvent", "run", "accepted", j.New("value", "known"), nil))
	if !errors.Is(err, conversations.ErrJobDetached) {
		t.Fatal("Core loss was not exercised", err)
	}
	retained := objectValue(j.Clone(fixture.retained))
	if objectValue(objectValue(retained.Get("record")).Get("reply")).Get("status") != "done" {
		t.Fatal("accepted record reply was lost", string(j.Encode(retained)))
	}
	original := fixture.pump.x.handler
	original.Close()
	replacement := New(original.root, "", "user-1", original.effect)
	t.Cleanup(replacement.Close)
	x, err := replacement.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	fixture.pump = &playbookPump{x: x, user: "user-1", frame: retained}
	next := playbookRecord("appendPlaybookRunEvent", "run", "next", j.New("value", "later"), nil)
	if _, err := fixture.pump.record(next); err == nil {
		t.Fatal("a new operation overwrote the original accepted receipt")
	}
	if _, err := fixture.pump.finishRecord(); err != nil {
		t.Fatal("accepted publication did not recover", err)
	}
	if _, err := fixture.pump.record(next); err != nil {
		t.Fatal("unrelated next operation received an old result", err)
	}
	for id, starts := range fixture.starts {
		if starts != 1 {
			t.Fatal("Core loss repeated accepted data mutation", id, starts)
		}
	}
	events := values(fixture.call("listPlaybookRunEvents", "run", 500))
	if len(events) != 2 || objectValue(events[0]).Get("eventType") != "accepted" || objectValue(events[1]).Get("eventType") != "next" {
		t.Fatal("recovery duplicated or reordered events", string(j.Encode(events)))
	}
}

func TestNativePlaybookPumpRetainsFinishUntilReplayPublicationRecovers(t *testing.T) {
	for _, accepted := range []bool{false, true} {
		t.Run(map[bool]string{false: "before-acceptance", true: "lost-acknowledgement"}[accepted], func(t *testing.T) {
			f := newPlaybookPumpFixture(t, true)
			f.pump.frame.Set("native", true)
			original := f.pump.x.handler
			physical := original.effect
			var mirrored *j.Object
			lost, repaired := false, false
			attempts := 0
			original.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action != "contextProvider" || q.Get("provider") != "playbook-transport" {
					return physical(ctx, action, user, args)
				}
				state := objectValue(q.Get("stream"))
				if state.Get("status") == "done" {
					attempts++
					if !lost {
						lost = true
						if accepted {
							mirrored = objectValue(j.Clone(state))
						}
						if err := f.pump.x.host.Detach(context.Background()); err != nil {
							return nil, err
						}
						return nil, errors.New("Core lost during replay publication")
					}
					// Recovery also survives a lost reply without changing the
					// original finish identity, replay events or expiry deadline.
					if !repaired {
						repaired = true
						mirrored = objectValue(j.Clone(state))
						return nil, errors.New("replay accepted; acknowledgement lost")
					}
					if !j.DeepEqual(mirrored, state) {
						t.Error("replay retry changed the accepted snapshot")
					}
				}
				mirrored = objectValue(j.Clone(state))
				return nil, nil
			}
			if _, err := f.pump.run(t.Context(), f.request, func(_ *j.Object, emit func(*j.Object) error) error {
				return emit(j.New("type", "done"))
			}); !errors.Is(err, conversations.ErrJobDetached) {
				t.Fatal("finish advanced despite an unacknowledged replay", err)
			}
			retained := objectValue(j.Clone(f.retained))
			if retained.Get("terminal") == nil || retained.Has("completed") {
				t.Fatal("failed replay publication was treated as completion", string(j.Encode(retained)))
			}
			if objectValue(f.call("getPlaybookRun", "run")).Get("status") != "running" {
				t.Fatal("canonical run finished before its replay was recoverable")
			}
			original.Close()
			replacement := New(original.root, "", "user-1", original.effect)
			t.Cleanup(replacement.Close)
			x, err := replacement.executionOwner(t.Context(), j.New("executionHost", "physical"))
			if err != nil {
				t.Fatal(err)
			}
			replacement.playbookStreamCall(j.New("host", "physical", "id", "run", "command", "get", "stream", mirrored))
			f.pump = &playbookPump{x: x, user: "user-1", frame: retained}
			status, err := f.pump.run(t.Context(), f.request, func(*j.Object, func(*j.Object) error) error {
				t.Error("accepted execution was repeated during finish repair")
				return nil
			})
			if err != nil || status != "done" || attempts != 3 || mirrored.Get("status") != "done" {
				t.Fatalf("finish replay did not recover: %v status=%s attempts=%d mirror=%s", err, status, attempts, j.Encode(mirrored))
			}
			counts := map[string]int{}
			for _, value := range values(f.call("listPlaybookRunEvents", "run", 500)) {
				counts[stringValue(objectValue(value).Get("eventType"))]++
			}
			if counts["run_start"] != 1 || counts["done"] != 1 || counts["run_end"] != 1 || len(values(mirrored.Get("events"))) != 1 {
				t.Fatal("recovery lost or repeated canonical/live events", counts, string(j.Encode(mirrored)))
			}
		})
	}
}

func TestNativePlaybookPumpRestoresCursorAfterPublishedCompletion(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	effects := 0
	detach := true
	execute := func(prepared *j.Object, emit func(*j.Object) error) error {
		return playbooks.RunExecution(t.Context(), t.Context(), j.New("executionId", f.pump.frame.Get("callId"), "steps", objectValue(prepared.Get("target")).Get("steps"),
			"outputs", prepared.Get("outputs"), "runId", "run", "cwd", prepared.Get("cwd")), playbooks.ExecutionHost{
			Resume: objectValue(f.pump.frame.Get("cursor")), Observe: f.pump.observeCursor,
			Execute: func(call, step *j.Object, control *playbooks.ExecutionControl, emit func(*j.Object) error) (string, error) {
				effects++
				call.Set("dispatched", true)
				return "accepted once", nil
			},
			Emit: func(event *j.Object) error {
				if err := emit(event); err != nil {
					return err
				}
				if detach && event.Get("type") == "node:complete" {
					detach = false
					return conversations.ErrJobDetached
				}
				return nil
			},
		})
	}
	if _, err := f.pump.run(t.Context(), f.request, execute); !errors.Is(err, conversations.ErrJobDetached) {
		t.Fatal("Core loss after canonical publication was not exercised", err)
	}
	retained := objectValue(j.Clone(f.retained))
	if objectValue(retained.Get("cursor")).Get("emission") == nil || retained.Get("recordOutcome") == nil {
		t.Fatal("cursor or accepted publication was lost", string(j.Encode(retained)))
	}
	original := f.pump.x.handler
	stream, _ := original.watchPlaybookStream(f.pump.x.node, "run")
	original.Close()
	replacement := New(original.root, "", "user-1", original.effect)
	t.Cleanup(replacement.Close)
	x, err := replacement.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	replacement.playbookStreamCall(j.New("host", "physical", "id", "run", "command", "get", "stream", stream))
	f.pump = &playbookPump{x: x, user: "user-1", frame: retained}
	status, err := f.pump.run(t.Context(), f.request, execute)
	if err != nil || status != "done" || effects != 1 {
		t.Fatalf("Core replacement lost or repeated accepted work: %v status=%s effects=%d", err, status, effects)
	}
	counts := map[string]int{}
	for _, value := range values(f.call("listPlaybookRunEvents", "run", 500)) {
		counts[stringValue(objectValue(value).Get("eventType"))]++
	}
	for _, kind := range []string{"run_start", "node:start", "node:complete", "done", "run_end"} {
		if counts[kind] != 1 {
			t.Fatalf("Core replacement duplicated or lost %s: %v", kind, counts)
		}
	}
	stream, _ = replacement.watchPlaybookStream("physical", "run")
	completed := 0
	for _, line := range values(stream.Get("events")) {
		if strings.Contains(stringValue(line), `"type":"node:complete"`) {
			completed++
		}
	}
	if completed != 1 {
		t.Fatal("replayed cursor duplicated the live completion", completed, string(j.Encode(stream)))
	}
}

func TestNativePlaybookPumpActualTSPredecessor(t *testing.T) {
	raw, err := os.ReadFile("testdata/playbook-pump-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	if objectValue(decoded).Get("predecessor") != "0f30d6c1c16c2bb7eb8f4d83d64691bff7548547" {
		t.Fatal("predecessor changed")
	}
	for _, value := range values(objectValue(decoded).Get("cases")) {
		test := objectValue(value)
		t.Run(stringValue(test.Get("name")), func(t *testing.T) {
			fixture := newPlaybookPumpFixture(t, test.Get("missing") != true)
			ctx, cancel := context.WithCancelCause(WithConversationTime(t.Context(), time.UnixMilli(1000)))
			defer cancel(nil)
			written := []any{}
			fixture.pump.emit = func(event *j.Object) error { written = append(written, streamLine(event)); return nil }
			status, err := fixture.pump.run(ctx, objectValue(test.Get("request")), func(_ *j.Object, emit func(*j.Object) error) error {
				for _, value := range values(test.Get("events")) {
					event := objectValue(value)
					if event.Get("type") != "node:start" {
						if test.Get("shutdown") == true {
							cancel(conversations.ErrJobShutdown)
						} else if test.Get("cancel") == true {
							cancel(context.Canceled)
						}
					}
					if err := emit(event); err != nil {
						return err
					}
				}
				if exception := stringValue(test.Get("exception")); exception != "" {
					return errors.New(exception)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			expected := objectValue(test.Get("expected"))
			if status != expected.Get("status") || !j.DeepEqual(written, expected.Get("written")) || !j.DeepEqual(fixture.operations, expected.Get("operations")) {
				t.Errorf("TS pump trace changed\nstatus=%s\noperations=%s\nexpected=%s", status, j.Encode(fixture.operations), j.Encode(expected.Get("operations")))
			}
			stream, _ := fixture.pump.x.handler.watchPlaybookStream("physical", "run")
			if finished := values(expected.Get("finished")); len(finished) != 1 || stream.Get("status") != finished[0] {
				t.Fatal("native stream completion changed")
			}
			wantEvents := []any{}
			for _, value := range values(expected.Get("streamEvents")) {
				if objectValue(value).Get("type") != "node:token" {
					wantEvents = append(wantEvents, streamLine(value))
				}
			}
			if !j.DeepEqual(stream.Get("events"), wantEvents) {
				t.Fatal("native stream lost canonical replay", string(j.Encode(stream)))
			}
			activities := []any{}
			for _, value := range fixture.pump.x.handler.activity.recent("user-1", 0) {
				event := objectValue(objectValue(value).Get("event"))
				switch event.Get("type") {
				case "playbook.started", "playbook.finished", "playbook.failed":
					activities = append(activities, j.New("type", event.Get("type"), "data", event.Without("type", "scope", "runId", "playbookId", "playbookName", "userId", "ts")))
				}
			}
			if !j.DeepEqual(activities, expected.Get("activities")) {
				t.Fatal("native lifecycle activity changed", string(j.Encode(activities)), string(j.Encode(expected.Get("activities"))))
			}
		})
	}
}

func TestNativePlaybookPumpSavesCompletionBeforeChildAcknowledgement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fixture := newPlaybookPumpFixture(t, true)
		fixture.lost = true
		acknowledged := 0
		fixture.pump.emit = func(event *j.Object) error {
			if event.Get("type") == "node:complete" {
				if fixture.call("getPlaybookStepOutput", "run", "step") != "Accepted output" {
					t.Error("completion reached viewer before canonical output")
				}
				return errors.New("viewer disconnected")
			}
			return nil
		}
		status, err := fixture.pump.run(t.Context(), fixture.request, func(prepared *j.Object, emit func(*j.Object) error) error {
			if prepared.Get("reasoningEffort") != "high" || objectValue(prepared.Get("outputs")).Get("source") != "{\"accepted\":true}" {
				t.Fatal("runner settings or structured inputs changed", string(j.Encode(prepared)))
			}
			return playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", objectValue(prepared.Get("target")).Get("steps"), "outputs", prepared.Get("outputs"), "runId", "run", "cwd", prepared.Get("cwd")), playbooks.ExecutionHost{
				Execute: func(call, step *j.Object, control *playbooks.ExecutionControl, emit func(*j.Object) error) (string, error) {
					call.Set("dispatched", true)
					return "Accepted output", emit(j.New("type", "node:token", "id", step.Get("id"), "text", "Accepted output"))
				},
				Emit: emit, Acknowledge: func(string) {
					if fixture.call("getPlaybookStepOutput", "run", "step") != "Accepted output" {
						t.Error("child receipt retired before canonical output")
					}
					acknowledged++
				},
			})
		})
		if err != nil || status != "done" || acknowledged != 1 {
			t.Fatal("canonical pump failed", status, acknowledged, err)
		}
		if fixture.lost {
			t.Fatal("lost publication reply was not exercised")
		}
		for id, starts := range fixture.starts {
			if starts != 1 {
				t.Fatal("canonical data operation repeated", id, starts)
			}
		}
		run := objectValue(fixture.call("getPlaybookRun", "run"))
		if run.Get("status") != "succeeded" || fixture.retained.Get("record") != nil || objectValue(fixture.retained.Get("completed")).Get("status") != "done" {
			t.Fatal("completion was not durably settled", string(j.Encode(run)))
		}
		events := values(fixture.call("listPlaybookRunEvents", "run", 500))
		completed := 0
		for _, value := range events {
			if objectValue(value).Get("eventType") == "node:complete" {
				completed++
			}
		}
		if completed != 1 {
			t.Fatal("lost reply duplicated or lost canonical completion", completed, string(j.Encode(events)))
		}
	})
}

func TestNativePlaybookPumpShutdownKeepsResumableCanonicalState(t *testing.T) {
	fixture := newPlaybookPumpFixture(t, true)
	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	status, err := fixture.pump.run(ctx, fixture.request, func(_ *j.Object, emit func(*j.Object) error) error {
		if err := emit(j.New("type", "node:start", "id", "step", "label", "Step")); err != nil {
			return err
		}
		cancel(conversations.ErrJobShutdown)
		if err := emit(j.New("type", "node:error", "id", "step", "label", "Step", "error", "Service shutdown")); err != nil {
			return err
		}
		return emit(j.New("type", "cancelled"))
	})
	if err != nil || status != "cancelled" {
		t.Fatal(status, err)
	}
	if run := objectValue(fixture.call("getPlaybookRun", "run")); run.Get("status") != "running" || run.Get("completedAt") != nil {
		t.Fatal("shutdown made recoverable run terminal", string(j.Encode(run)))
	}
	if step := objectValue(fixture.call("getPlaybookRunStep", "run", "step")); step.Get("status") != "interrupted" {
		t.Fatal("shutdown lost interrupted step", string(j.Encode(step)))
	}
}

func TestNativePlaybookPumpMissingRunDoesNotCreateEmptyState(t *testing.T) {
	fixture := newPlaybookPumpFixture(t, false)
	called := false
	status, err := fixture.pump.run(t.Context(), fixture.request, func(*j.Object, func(*j.Object) error) error { called = true; return nil })
	if err != nil || status != "error" || called || fixture.call("getPlaybookRun", "run") != nil {
		t.Fatal("missing canonical run bootstrapped execution", status, called, err)
	}
}

func TestNativePlaybookPumpRestoresCompletedOutputsAndRejectsMissingOutput(t *testing.T) {
	for _, missing := range []bool{false, true} {
		t.Run(map[bool]string{false: "saved", true: "missing"}[missing], func(t *testing.T) {
			f := newPlaybookPumpFixture(t, true)
			operations := []any{
				playbookRecord("updatePlaybookRun", "run", j.New("startedAt", 1000)),
				playbookRecord("upsertPlaybookRunStep", j.New("runId", "run", "stepId", "fetch", "stepType", "prompt", "status", "succeeded")),
				playbookRecord("upsertPlaybookRunStep", j.New("runId", "run", "stepId", "read", "stepType", "prompt", "status", "interrupted")),
			}
			if !missing {
				operations = append(operations, playbookRecord("appendPlaybookRunEvent", "run", "node:complete", j.New("type", "node:complete", "id", "fetch", "output", "cached article list"), "fetch"))
			}
			if _, err := f.pump.record(operations...); err != nil {
				t.Fatal(err)
			}
			called := false
			status, err := f.pump.run(t.Context(), f.request, func(prepared *j.Object, emit func(*j.Object) error) error {
				called = true
				resume := objectValue(prepared.Get("resume"))
				if objectValue(resume.Get("outputs")).Get("fetch") != "cached article list" || !j.DeepEqual(resume.Get("interrupted"), []any{"read"}) {
					t.Fatal("native caller lost saved output/interruption", string(j.Encode(resume)))
				}
				return emit(j.New("type", "done"))
			})
			run := objectValue(f.call("getPlaybookRun", "run"))
			if err != nil || run.Get("startedAt") != float64(1000) {
				t.Fatal("resume changed its original start", err, run)
			}
			if missing {
				if called || status != "error" || !strings.Contains(stringValue(run.Get("error")), `completed step "fetch" has no durable output event`) {
					t.Fatal("missing output authorized replay", called, status, run)
				}
			} else if !called || status != "done" {
				t.Fatal("saved output did not resume", called, status)
			}
		})
	}
}

func TestNativePlaybookPumpRestoresSavedPrivatePermissionScope(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	f.request.Del("toolPermissionScope")
	if _, err := f.pump.record(playbookRecord("appendPlaybookRunEvent", "run", "permission_scope", j.New("profile", "inner_thought", "sessionId", "inner_private"), nil)); err != nil {
		t.Fatal(err)
	}
	status, err := f.pump.run(t.Context(), f.request, func(prepared *j.Object, emit func(*j.Object) error) error {
		scope := objectValue(prepared.Get("scope"))
		if scope.Get("profile") != "inner_thought" || scope.Get("sessionId") != "inner_private" || !j.DeepEqual(scope.Get("settings"), f.request.Get("settings")) {
			t.Fatal("private child acquired general playbook permissions", string(j.Encode(scope)))
		}
		return emit(j.New("type", "done"))
	})
	if err != nil || status != "done" {
		t.Fatal(status, err)
	}
}

func TestNativePlaybookPumpPublishesItsRetainedDataFailureAfterCoreLoss(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	if _, err := f.pump.record(playbookRecord("upsertPlaybookRunStep", j.New("runId", "run", "stepId", "fetch", "stepType", "prompt", "status", "succeeded"))); err != nil {
		t.Fatal(err)
	}
	f.detachAfterReply, f.detachRecordMethod = true, "prepareExecutionResume"
	called := false
	execute := func(*j.Object, func(*j.Object) error) error { called = true; return nil }
	if _, err := f.pump.run(t.Context(), f.request, execute); !errors.Is(err, conversations.ErrJobDetached) {
		t.Fatal("Core loss before failed data acknowledgement was not exercised", err)
	}
	retained := objectValue(j.Clone(f.retained))
	if objectValue(objectValue(objectValue(retained.Get("record")).Get("reply")).Get("failure")) == nil {
		t.Fatal("original data failure was not retained", string(j.Encode(retained)))
	}
	original := f.pump.x.handler
	original.Close()
	replacement := New(original.root, "", "user-1", original.effect)
	t.Cleanup(replacement.Close)
	x, err := replacement.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	f.pump = &playbookPump{x: x, user: "user-1", frame: retained}
	status, err := f.pump.run(t.Context(), f.request, execute)
	run := objectValue(f.call("getPlaybookRun", "run"))
	if err != nil || called || status != "error" || run.Get("status") != "failed" || !strings.Contains(stringValue(run.Get("error")), `completed step "fetch" has no durable output event`) {
		t.Fatal("failed data receipt blocked publication or authorized replay", err, called, status, string(j.Encode(run)))
	}
	for id, starts := range f.starts {
		if starts != 1 {
			t.Fatal("recovery repeated a data operation", id, starts)
		}
	}
}

func TestNativePlaybookPumpKeepsStoragePreparationPendingAcrossCoreReplacement(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	_, err := f.pump.run(t.Context(), f.request, func(*j.Object, func(*j.Object) error) error {
		return conversations.JobStorageUnavailable("Preparation source temporarily unavailable")
	})
	var unavailable *conversations.JobStorageError
	if !errors.As(err, &unavailable) || objectValue(f.call("getPlaybookRun", "run")).Get("status") != "running" || f.pump.frame.Get("terminal") != nil {
		t.Fatal("storage preparation became a terminal run failure", err, string(j.Encode(f.pump.frame)))
	}
	retained := objectValue(j.Clone(f.retained))
	original := f.pump.x.handler
	original.Close()
	replacement := New(original.root, "", "user-1", original.effect)
	t.Cleanup(replacement.Close)
	x, err := replacement.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	f.pump = &playbookPump{x: x, user: "user-1", frame: retained}
	status, err := f.pump.run(t.Context(), f.request, func(*j.Object, func(*j.Object) error) error { return nil })
	starts := 0
	for _, value := range values(f.call("listPlaybookRunEvents", "run", 500)) {
		event := objectValue(value)
		if event.Get("eventType") == "run_start" {
			starts++
		}
		if event.Get("eventType") == "run_error" {
			t.Fatal("recoverable storage failure was published as an execution error")
		}
	}
	if err != nil || status != "done" || starts != 1 {
		t.Fatal("storage recovery restarted canonical execution", status, err, starts)
	}
}
