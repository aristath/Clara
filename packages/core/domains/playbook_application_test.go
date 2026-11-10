package domains

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Captured by running the unchanged TS admission function at the pinned
// predecessor. Its mocked definition had no executable steps, so its content
// hash is deliberately excluded when comparing an actual editable definition.
func TestNativeManualAdmissionMatchesIndependentTSPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/manual-admission-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil || objectValue(fixture).Get("source") != "7060c695f89bdbfe143c9f084e9a901a92f9f4a9" {
		t.Fatal("missing pinned predecessor", err)
	}
	for _, value := range values(objectValue(fixture).Get("rows")) {
		row := objectValue(value)
		t.Run(j.String(row.Get("runAs"))+stringValue(row.Get("case")), func(t *testing.T) {
			h, provider, directory := nativeManualFixture(t, `await finish({ok:true,text:"Unused parity fixture"});`)
			bookDir := filepath.Join(filepath.Dir(directory), "daily-research")
			if err := os.MkdirAll(bookDir, 0700); err != nil {
				t.Fatal(err)
			}
			metadata := j.New("name", "Daily Research", "enabled", true, "runAs", row.Get("runAs"))
			if err := os.WriteFile(filepath.Join(bookDir, "playbook.json"), j.Encode(metadata), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(bookDir, "playbook.js"), []byte(`await finish({ok:true});`), 0600); err != nil {
				t.Fatal(err)
			}
			expected := objectValue(row.Get("run"))
			body := j.New("inputs", expected.Get("inputs"), "reasoning_effort", "medium")
			if row.Get("case") == "invalid-inputs" {
				body.Set("inputs", []any{})
			}
			request := j.New("playbookId", "daily-research", "runId", "accepted-source", "triggeringUserId", "user-1", "body", body)
			prepared, err := h.preparePlaybookAdmission("user-1", "start", request)
			if row.Get("case") == "invalid-inputs" {
				var problem failure
				if !errors.As(err, &problem) || float64(problem.status) != objectValue(row.Get("failure")).Get("status") || problem.message != objectValue(row.Get("failure")).Get("message") {
					t.Fatal("predecessor validation changed", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			project := func(actual, expected *j.Object, exclude string) *j.Object {
				out := j.New()
				for _, key := range expected.Keys() {
					if key != exclude {
						out.Set(key, actual.Get(key))
					}
				}
				return out
			}
			want := expected.Copy()
			want.Del("playbookHash")
			if got := project(objectValue(prepared.Get("run")), expected, "playbookHash"); !j.DeepEqual(got, want) {
				t.Fatal("predecessor admission metadata changed", string(j.Encode(got)), string(j.Encode(want)))
			}
			for range 2 {
				reply := provider.records([]any{playbookRecord("admitManualExecution", prepared)})
				result := objectValue(values(reply.Get("value"))[0])
				if reply.Has("failure") || result.Get("playbookRunId") != objectValue(row.Get("result")).Get("playbookRunId") {
					t.Fatal("accepted identity changed", string(j.Encode(reply)))
				}
			}
			work, err := provider.runtime.Read("getWorkItem", "accepted-source")
			expectedWork := objectValue(row.Get("work")).Copy()
			// The TS capture records enqueue's playbookName argument; the
			// existing canonical queue stores that argument as its title.
			expectedWork.Set("title", expectedWork.Get("playbookName"))
			expectedWork.Del("playbookName")
			if err != nil || !j.DeepEqual(project(objectValue(work), expectedWork, ""), expectedWork) {
				t.Fatal("predecessor work metadata changed", err, string(j.Encode(work)))
			}
			changed := objectValue(j.Clone(prepared))
			objectValue(changed.Get("run")).Set("inputs", j.New("changed", true))
			result := provider.records([]any{playbookRecord("admitManualExecution", changed)})
			problem := objectValue(values(result.Get("value"))[0])
			if problem.Get("status") != objectValue(row.Get("failure")).Get("status") || problem.Get("error") != objectValue(row.Get("failure")).Get("message") {
				t.Fatal("predecessor conflict changed", string(j.Encode(problem)))
			}
			all, err := provider.runtime.Read("listWorkItems")
			if err != nil || len(values(all)) != 2 { // Includes the fixture's settled setup item.
				t.Fatal("reattaching duplicated canonical work", err)
			}
		})
	}
}

func nativeManualFixture(t *testing.T, source string) (*Handler, *ExecutionProvider, string) {
	t.Helper()
	h, provider, directory := nativePlaybookQueueFixture(t, source)
	if result := provider.records([]any{playbookRecord("finishWorkItem", "accepted-run", "cancelled", "fixture setup")}); result.Has("failure") {
		t.Fatal(string(j.Encode(result)))
	}
	return h, provider, directory
}

func nativePlaybookRequest(t *testing.T, h *Handler, method, path, body, user string, receipt bool) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if receipt {
		r.Header.Set("X-Clara-Run-Receipt", "1")
	}
	w := httptest.NewRecorder()
	if !h.Serve(w, r, user, false) {
		t.Fatal("playbook path was forwarded to a legacy host", method, path)
	}
	return w
}

func waitManualWork(t *testing.T, provider *ExecutionProvider, id string) *j.Object {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		value, err := provider.runtime.Read("getWorkItem", id)
		item := objectValue(value)
		if err == nil && containsString([]string{"done", "cancelled", "error"}, stringValue(item.Get("status"))) {
			return item
		}
		if time.Now().After(deadline) {
			t.Fatal("manual work did not settle", err, string(j.Encode(item)), nativePlaybookPendingCalls(provider))
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestNativeManualHTTPPreservesReceiptExecutionIdentityAndOpaqueInputs(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted", "x"); await finish({ok:true,text:"Manual native α🐾"});`)
	if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(j.New("name", "Native queue", "enabled", true, "cwd", directory, "runAs", "caller")), 0600); err != nil {
		t.Fatal(err)
	}
	response := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", `{"runAsUserId":"user-2","inputs":{"sources":[{"session_id":"chat","message_id":7}],"enabled":true},"reasoning_effort":"medium"}`, "user-1", true)
	value, err := j.Decode(response.Body.Bytes())
	id := stringValue(objectValue(value).Get("playbookRunId"))
	if err != nil || response.Code != 200 || id == "" {
		t.Fatal("native manual admission failed", response.Code, response.Body.String(), err)
	}
	raw, err := provider.runtime.Read("getPlaybookRun", id)
	run := objectValue(raw)
	if err != nil || run.Get("triggeringUserId") != "user-1" || run.Get("runAsUserId") != "user-1" || run.Get("mode") != "manual" || run.Get("reasoningEffort") != "medium" || run.Get("workItemId") != id || !strings.HasPrefix(stringValue(run.Get("playbookHash")), "sha256:") || run.Get("title") != "Native queue" {
		t.Fatal("manual admission changed execution identity", err, string(j.Encode(run)))
	}
	if !j.DeepEqual(run.Get("inputs"), j.New("sources", []any{j.New("session_id", "chat", "message_id", float64(7))}, "enabled", true)) {
		t.Fatal("manual input envelope changed", string(j.Encode(run)))
	}
	if work := waitManualWork(t, provider, id); work.Get("status") != "done" {
		t.Fatal("native manual run failed", string(j.Encode(work)))
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("manual admission repeated execution", string(data), err)
	}
	stopNativeQueue(t, h, provider)
}

func TestNativeManualHTTPKeepsLegacySSEAndValidation(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `await finish({ok:true,text:"Shared manual result"});`)
	response := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", `{"inputs":{"literal":"α🐾"}}`, "user-1", false)
	if response.Code != 200 || response.Header().Get("Content-Type") != "text/event-stream" || response.Header().Get("X-Playbook-Run-Id") == "" || !strings.Contains(response.Body.String(), `"type":"node:waiting"`) || !strings.Contains(response.Body.String(), `"type":"done"`) {
		t.Fatal("legacy manual SSE negotiation changed", response.Code, response.Header(), response.Body.String())
	}
	id := response.Header().Get("X-Playbook-Run-Id")
	value, err := provider.runtime.Read("getPlaybookRun", id)
	if err != nil || objectValue(value).Get("runAsUserId") != "clara" || objectValue(value).Get("triggeringUserId") != "user-1" {
		t.Fatal("shared run context changed", err, string(j.Encode(value)))
	}
	bad := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", `{"inputs":[]}`, "user-1", true)
	if bad.Code != 400 || !strings.Contains(bad.Body.String(), "inputs must be an object") {
		t.Fatal(bad.Code, bad.Body.String())
	}
	missing := nativePlaybookRequest(t, h, "POST", "/api/playbooks/not-here/run", `{}`, "user-1", true)
	if missing.Code != 404 {
		t.Fatal(missing.Code, missing.Body.String())
	}
	if work := waitManualWork(t, provider, id); work.Get("status") != "done" {
		t.Fatal(string(j.Encode(work)))
	}
	stopNativeQueue(t, h, provider)
}

func TestNativeManualAdmissionAttachesToTheAcceptedCanonicalRun(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `await finish({ok:true,text:"Original result"});`)
	request := j.New("playbookId", "native-queue", "runId", "stable-manual", "triggeringUserId", "user-1", "body", j.New("inputs", j.New("literal", []any{float64(1), true, nil})))
	for range 2 {
		reply, err := h.callPlaybookApplication(context.Background(), "user-1", "start", request)
		if err != nil || reply.Get("playbookRunId") != "stable-manual" {
			t.Fatal(err, string(j.Encode(reply)))
		}
	}
	changed := request.Copy()
	changed.Set("body", j.New("inputs", j.New("different", true)))
	if _, err := h.callPlaybookApplication(context.Background(), "user-1", "start", changed); err == nil || !strings.Contains(err.Error(), "identity conflicts") {
		t.Fatal("accepted identity was replaced", err)
	}
	items, err := provider.runtime.Read("listWorkItems")
	if err != nil || len(values(items)) != 2 {
		t.Fatal("reattachment queued another action", err, string(j.Encode(items)))
	}
	if work := waitManualWork(t, provider, "stable-manual"); work.Get("status") != "done" {
		t.Fatal(string(j.Encode(work)))
	}
	stopNativeQueue(t, h, provider)
}

func TestNativeManualHTTPKeepsPrivateRunsAndSelectedCancellationScoped(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/accepted","x");
const result=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done; printf original',"--",playbook.dir+"/child",playbook.dir+"/continue"],{encoding:"utf8"});
await finish({ok:true,text:result.stdout||"Cancelled controlled child"});`)
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600) })
	if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(j.New("name", "Native queue", "enabled", true, "cwd", directory, "runAs", "caller")), 0600); err != nil {
		t.Fatal(err)
	}
	if result := provider.records([]any{playbookRecord("createPlaybookRun", j.New("id", "older", "playbookId", "native-queue", "mode", "manual", "runAsUserId", "user-1", "triggeringUserId", "user-1", "status", "succeeded"))}); result.Has("failure") {
		t.Fatal(string(j.Encode(result)))
	}
	started := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", `{}`, "user-1", true)
	value, err := j.Decode(started.Body.Bytes())
	id := stringValue(objectValue(value).Get("playbookRunId"))
	if err != nil || started.Code != 200 || id == "" {
		t.Fatal(started.Code, started.Body.String(), err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		data, _ := os.ReadFile(filepath.Join(directory, "child"))
		if string(data) == "x" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled manual child was not admitted")
		}
		time.Sleep(5 * time.Millisecond)
	}
	private := nativePlaybookRequest(t, h, "GET", "/api/playbooks/native-queue/run", "", "user-2", true)
	if private.Code != 200 || !strings.Contains(private.Body.String(), `"playbookRunId":null`) {
		t.Fatal("private run leaked to receipt reader", private.Code, private.Body.String())
	}
	stream := nativePlaybookRequest(t, h, "GET", "/api/playbooks/native-queue/run", "", "user-2", false)
	if stream.Code != 204 || stream.Body.Len() != 0 {
		t.Fatal("private stream leaked", stream.Code, stream.Body.String())
	}
	for _, entry := range []struct{ path, user string }{
		{"/api/playbooks/native-queue/run?runId=" + id, "user-2"},
		{"/api/playbooks/another/run?runId=" + id, "user-1"},
		{"/api/playbooks/native-queue/run?runId=older", "user-1"},
	} {
		response := nativePlaybookRequest(t, h, "DELETE", entry.path, "", entry.user, false)
		if response.Code != 404 || response.Body.Len() != 0 {
			t.Fatal("wrong cancellation target was accepted", entry, response.Code, response.Body.String())
		}
	}
	current, err := provider.runtime.Read("getWorkItem", id)
	if err != nil || objectValue(current).Get("status") != "running" {
		t.Fatal("selected cancellation affected the replacement run", err, string(j.Encode(current)))
	}
	stopped := nativePlaybookRequest(t, h, "DELETE", "/api/playbooks/native-queue/run?runId="+id, "", "user-1", false)
	if stopped.Code != 204 || stopped.Body.Len() != 0 {
		t.Fatal("accepted manual cancellation failed", stopped.Code, stopped.Body.String())
	}
	if item := waitManualWork(t, provider, id); item.Get("status") != "cancelled" {
		t.Fatal("manual cancellation was lost", string(j.Encode(item)))
	}
	for _, name := range []string{"accepted", "child"} {
		if data, err := os.ReadFile(filepath.Join(directory, name)); err != nil || string(data) != "x" {
			t.Fatal("cancel repeated accepted work", name, string(data), err)
		}
	}
	stopNativeQueue(t, h, provider)
}

func TestNativeManualKnownFailurePublishesOnceAndRetiresPhysicalReceipts(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c","exit 7"],{encoding:"utf8"});throw new Error("Known helper failure: "+child.status);`)
	request := j.New("playbookId", "native-queue", "runId", "known-failure", "triggeringUserId", "user-1", "body", j.New())
	for range 2 {
		reply, err := h.callPlaybookApplication(t.Context(), "user-1", "start", request)
		if err != nil || reply.Get("playbookRunId") != "known-failure" {
			t.Fatal("known failed run lost its accepted identity", err)
		}
		if work := waitManualWork(t, provider, "known-failure"); work.Get("status") != "error" {
			t.Fatal("confirmed failure was not published", string(j.Encode(work)))
		}
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("reconnecting to a known failure repeated execution", string(data), err)
	}
	stopNativeQueue(t, h, provider)
}

func TestNativePlaybookQueueHTTPNormalizesBatchAndUsesCanonicalDedupe(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `const child=require("node:child_process").spawnSync("/bin/sh",["-c",'while [ ! -f "$1" ]; do /bin/sleep 0.01; done; printf accepted',"--",playbook.dir+"/continue"],{encoding:"utf8"});await finish({ok:true,text:child.stdout});`)
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600) })
	response := nativePlaybookRequest(t, h, "POST", "/api/playbook-queue", `[{"playbook":" Native queue ","inputs":{"sources":[{"id":7}],"flag":true},"dedupe_key":"same","title":" Selected title ","priority":"3.8"},{"playbook":"native-queue","inputs":{"sources":[{"id":7}],"flag":true},"dedupeKey":"same"}]`, "user-1", false)
	value, err := j.Decode(response.Body.Bytes())
	items := values(objectValue(value).Get("items"))
	if err != nil || response.Code != 201 || len(items) != 2 {
		t.Fatal("native queue batch failed", response.Code, response.Body.String(), err, nativePlaybookPendingCalls(provider))
	}
	first, second := objectValue(items[0]), objectValue(items[1])
	if first.Get("id") != second.Get("id") || first.Get("priority") != float64(3) || first.Get("title") != "Selected title" || first.Get("runAsUserId") != "clara" || first.Get("dedupeKey") != "same" {
		t.Fatal("queue normalization or deduplication changed", response.Body.String())
	}
	single := nativePlaybookRequest(t, h, "POST", "/api/playbook-queue", `{"playbook":"native-queue","dedupe_key":"same","inputs":{"sources":[{"id":7}],"flag":true}}`, "user-1", false)
	decoded, err := j.Decode(single.Body.Bytes())
	one := objectValue(decoded)
	if err != nil || single.Code != 201 || one.Has("items") || objectValue(one.Get("item")).Get("id") != first.Get("id") || !j.DeepEqual(objectValue(one.Get("item")).Get("inputs"), j.New("sources", []any{j.New("id", float64(7))}, "flag", true)) {
		t.Fatal("single enqueue response lost its original shape, input values or deduplication", err, single.Code, single.Body.String())
	}
	for _, body := range []string{`[]`, `{"playbook":"native-queue","eligibleAt":null}`, `{"playbook":"native-queue","inputs":[]}`, `{"playbook":"native-queue","priority":true}`} {
		rejected := nativePlaybookRequest(t, h, "POST", "/api/playbook-queue", body, "user-1", false)
		if rejected.Code != 400 {
			t.Fatal("invalid queue request admitted", body, rejected.Code, rejected.Body.String())
		}
	}
	if err := os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	if item := waitManualWork(t, provider, stringValue(first.Get("id"))); item.Get("status") != "done" {
		t.Fatal(string(j.Encode(item)))
	}
	stopNativeQueue(t, h, provider)
}
