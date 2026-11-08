package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeNestedPlaybookRejectsRecursionAndPrecancelBeforeEffects(t *testing.T) {
	for _, stack := range [][]any{{"parent"}, {"parent", "child"}} {
		t.Run(fmt.Sprint(stack), func(t *testing.T) {
			f := newPlaybookPumpFixture(t, false)
			a := &playbookActions{p: f.pump, runID: "probe", request: j.New("playbookStack", stack)}
			_, err := a.nested(t.Context(), j.New(), "parent", nil, "", nil)
			ancestry := []string{}
			for _, id := range append(stack, "parent") {
				ancestry = append(ancestry, stringValue(id))
			}
			if err == nil || err.Error() != "Recursive playbook call: "+strings.Join(ancestry, " -> ") || len(f.operations) != 0 || len(f.starts) != 0 {
				t.Fatal("recursive call reached child execution", err, f.operations, f.starts)
			}
		})
	}
	t.Run("parent stopped", func(t *testing.T) {
		f := newPlaybookPumpFixture(t, false)
		a := &playbookActions{p: f.pump}
		ctx, cancel := context.WithCancelCause(t.Context())
		stopped := errors.New("Parent stopped")
		cancel(stopped)
		_, err := a.nested(ctx, j.New(), "identity-seeds", nil, "", nil)
		if !errors.Is(err, stopped) || len(f.operations) != 0 || len(f.starts) != 0 {
			t.Fatal("pre-cancelled call reached child execution", err, f.operations, f.starts)
		}
	})
}

func TestNativeToolPlaybookPreservesItsParentInputsScopeAndSettlement(t *testing.T) {
	for _, explicit := range []bool{false, true} {
		t.Run(fmt.Sprintf("explicit=%v", explicit), func(t *testing.T) {
			f := nativeScriptFixture(t, func(_ http.ResponseWriter, _ *http.Request, _ *j.Object) { t.Error("unexpected model") })
			x, h := f.pump.x, f.pump.x.handler
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			definition := filepath.Join(h.root, "playbooks", "native-child")
			if err := os.MkdirAll(definition, 0700); err != nil {
				t.Fatal(err)
			}
			for name, content := range map[string][]byte{
				"playbook.json": j.Encode(j.New("name", "Native child", "cwd", dir)),
				"playbook.js": []byte(`if(process.env.prompt!=="literal prompt"||process.env.operation!=="edit")throw new Error("Inputs changed");
await finish({ok:true,text:"Original nested output"});`),
			} {
				if err := os.WriteFile(filepath.Join(definition, name), content, 0600); err != nil {
					t.Fatal(err)
				}
			}
			original := h.effect
			guards := map[string]*j.Object{}
			starts, acknowledgements := 0, 0
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				id := stringValue(q.Get("id"))
				if action != "jobProvider" || strings.Contains(id, "playbook-record:") || strings.HasSuffix(id, ":playbook-javascript") || q.Get("command") == "list" {
					return original(ctx, action, user, args)
				}
				switch q.Get("command") {
				case "start":
					effect := objectValue(objectValue(q.Get("input")).Get("effect"))
					if effect.Get("kind") != "playbook-guard" {
						t.Error("nested tool escaped to the legacy runner", string(j.Encode(q)))
					}
					starts++
					guards[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", nil)
				case "ack":
					acknowledgements++
					delete(guards, id)
				}
				if reply := guards[id]; reply != nil {
					return reply.Copy(), nil
				}
				return j.New("host", "physical", "status", "missing"), nil
			}
			owner := j.New("userId", "user-1", "runId", "run", "profile", "chat", "sessionId", "chat", "workspace", dir)
			if explicit {
				owner.Set("runId", "unrelated-chat-run")
				owner.Set("playbookRunId", "run")
			}
			job := j.New("id", "accepted-job", "name", "generate_video", "callId", "original-call", "owner", owner, "status", "succeeded")
			next := j.New("domain", "tool-invoke", "op", "generate_video", "user", "user-1", "callId", jobInvocation(job), "toolInvocation", j.New("user", "user-1", "name", "generate_video"), "context", j.New("profile", "chat", "sessionId", "chat", "parentIteration", 3))
			settings := f.request.Get("settings")
			scope := j.New("profile", "chat", "sessionId", "chat", "settings", settings)
			effect := j.New("kind", "tool-playbook", "playbookId", "native-child", "inputs", j.New("operation", "edit", "prompt", "literal prompt"), "settings", settings, "scope", scope)
			reply, err := x.nativeToolPlaybook(t.Context(), job, next, effect, "tool-effect:tool-playbook")
			if err != nil || reply.Get("failure") != nil {
				t.Fatal("native nested tool failed", err, string(j.Encode(reply)))
			}
			if result := mediaPlaybookResult(objectValue(reply.Get("value"))); !j.DeepEqual(result.Get("result"), j.New("ok", true, "text", "Original nested output")) {
				t.Fatal("nested raw result changed", string(j.Encode(reply)))
			}
			h.playbookRunMu.Lock()
			child := h.playbookRuns["accepted-job:playbook:nested"]
			var request *j.Object
			if child != nil {
				request = objectValue(j.Clone(child.request))
			}
			h.playbookRunMu.Unlock()
			if request == nil || !j.DeepEqual(request.Get("settings"), settings) || !j.DeepEqual(request.Get("toolPermissionScope"), scope) || !j.DeepEqual(request.Get("initialOutputs"), effect.Get("inputs")) || !j.DeepEqual(request.Get("playbookStack"), []any{"example", "native-child"}) || request.Get("parentJobId") != "accepted-job" || request.Get("parentIteration") != float64(3) {
				t.Fatal("nested invocation lost its settings, inputs, scope or coordinator parent", string(j.Encode(request)))
			}
			runID, err := h.playbookInterpret("nested-invocation", "run", job.Get("id"), "native-child", []any{"example"})
			if err != nil {
				t.Fatal(err)
			}
			parentEvents := values(f.call("listPlaybookRunEvents", "run", 500))
			childEvents := values(f.call("listPlaybookRunEvents", runID, 500))
			contains := func(events []any, kind string, payload any) bool {
				for _, value := range events {
					event := objectValue(value)
					if event.Get("eventType") == kind && j.DeepEqual(event.Get("payload"), payload) {
						return true
					}
				}
				return false
			}
			if !contains(parentEvents, "child_run", j.New("runId", runID, "playbookId", "native-child", "callId", job.Get("id"))) || !contains(childEvents, "tool_origin", j.New("jobId", job.Get("id"))) || !contains(childEvents, "permission_scope", scope.Without("settings")) {
				t.Fatal("nested parent, tool identity or scope changed", string(j.Encode(parentEvents)), string(j.Encode(childEvents)))
			}
			if replay, err := x.nativeToolPlaybook(t.Context(), job, next, effect, "tool-effect:tool-playbook"); err != nil || !j.DeepEqual(replay, reply) || starts != 1 || acknowledgements != 0 {
				t.Fatal("accepted nested output repeated execution or retired its guard", err, starts, acknowledgements)
			}
			completed := h.retainToolReply(x.registryContext(t.Context()), next, mediaPlaybookResult(objectValue(reply.Get("value"))))
			if objectValue(completed.Get("next")).Get("playbookAction") != "accepted-job:playbook" {
				t.Fatal("tool result lost its nested receipt before canonical publication")
			}
			if ready, err := x.acknowledgeTool(t.Context(), job); err != nil || !ready || acknowledgements != 1 || len(guards) != 0 {
				t.Fatal("canonical tool acknowledgement leaked its nested guard", ready, err, acknowledgements, len(guards))
			}
		})
	}
}

func TestNativeToolPlaybookKeepsItsAcceptedQueueDecision(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	x, h := f.pump.x, f.pump.x.handler
	original := h.effect
	starts := 0
	raw := j.New("run", j.New("id", "accepted-job", "status", "succeeded"), "output", j.New("output", "original queued output"), "waitedMs", 123)
	physical := map[string]*j.Object{}
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		id := stringValue(q.Get("id"))
		if action != "jobProvider" || strings.Contains(id, "playbook-record:") || strings.HasSuffix(id, ":playbook-javascript") {
			return original(ctx, action, user, args)
		}
		if q.Get("command") == "start" {
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			if !j.DeepEqual(effect, j.New("kind", "playbook-run", "playbookId", "editable", "inputs", j.New("prompt", "literal"), "runId", "accepted-job", "queue", true)) {
				t.Error("Go changed the queue request", string(j.Encode(effect)))
			}
			starts++
			physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", raw)
		}
		if reply := physical[id]; reply != nil {
			return reply.Copy(), nil
		}
		return j.New("host", "physical", "status", "missing"), nil
	}
	job := j.New("id", "accepted-job", "name", "generate_image", "callId", "original", "owner", j.New("userId", "user-1", "runId", "chat-run"))
	next := j.New("domain", "tool-invoke", "user", "user-1", "callId", jobInvocation(job), "toolInvocation", j.New("user", "user-1", "name", "generate_image"))
	effect := j.New("kind", "tool-playbook", "playbookId", "editable", "inputs", j.New("prompt", "literal"))
	reply, err := x.nativeToolPlaybook(t.Context(), job, next, effect, "tool-effect:tool-playbook")
	if err != nil || !j.DeepEqual(reply.Get("value"), raw) || starts != 1 {
		t.Fatal("queue result was changed or repeated", err, starts, string(j.Encode(reply)))
	}
	// A later parent observation cannot reroute this already accepted invocation.
	if _, err := f.pump.record(playbookRecord("createPlaybookRun", j.New("id", "chat-run", "playbookId", "later-parent", "mode", "manual", "runAsUserId", "user-1", "status", "running"))); err != nil {
		t.Fatal(err)
	}
	replay, err := x.nativeToolPlaybook(t.Context(), job, next, effect, "tool-effect:tool-playbook")
	if err != nil || !j.DeepEqual(replay, reply) || starts != 1 {
		t.Fatal("replay changed its accepted queue decision", err, starts, string(j.Encode(replay)))
	}
}
