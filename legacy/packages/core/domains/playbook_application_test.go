package domains

import (
	"context"

	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCompletedPlaybookAdmissionDoesNotBecomePendingAfterCoreReplacement(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/effect","x"); await finish({ok:true,text:"Original completion"});`)
	if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1"), 0700); err != nil {
		t.Fatal(err)
	}
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
	request := j.New("domain", "playbook-application", "command", "start", "user", "user-1", "callId", "completed-admission",
		"request", j.New("playbookId", "native-queue", "runId", "completed-run", "triggeringUserId", "user-1", "body", j.New()))
	ctx := WithConsumer(t.Context(), storage.WriterIdentity(os.Getpid()))
	reply := h.privateRequest(ctx, request)
	if reply.Has("error") || objectValue(reply.Get("result")).Get("playbookRunId") != "completed-run" {
		t.Fatal("original admission failed", string(j.Encode(reply)))
	}
	if work := waitManualWork(t, provider, "completed-run"); work.Get("status") != "done" {
		t.Fatal("accepted work did not finish", string(j.Encode(work)))
	}
	lookup := func() any {
		t.Helper()
		observed, err := provider.Call(t.Context(), "domainObservations", "user-1", j.New("lookupCall", "completed-admission"))
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range values(objectValue(observed).Get("active")) {
			if objectValue(value).Get("callId") == "completed-admission" {
				return j.Clone(value)
			}
		}
		t.Fatal("original completion receipt disappeared")
		return nil
	}
	original := lookup()
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	defer replacement.Close()
	if err := replacement.restoreObservations(t.Context()); err != nil {
		t.Fatal(err)
	}
	replacement.pendingMu.Lock()
	pending := len(replacement.pending)
	replacement.pendingMu.Unlock()
	if pending != 0 {
		t.Fatal("completed admission was restored as unfinished work", pending)
	}
	if !j.DeepEqual(original, lookup()) {
		t.Fatal("replacement acknowledged or changed the retained completion")
	}
	replacement.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
	replacement.ConfigureNotifications(filepath.Join(h.appRoot, "missing-credentials"), nil)
	if replay := replacement.privateRequest(ctx, request); !j.DeepEqual(reply, replay) {
		t.Fatal("retry lost its original completed reply", string(j.Encode(replay)))
	}
	drain, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := replacement.Drain(drain); err != nil {
		t.Fatal("completed work blocked full drain", err)
	}
	if effect, err := os.ReadFile(filepath.Join(directory, "effect")); err != nil || string(effect) != "x" {
		t.Fatal("completed effect repeated", string(effect), err)
	}
	if !j.DeepEqual(original, lookup()) {
		t.Fatal("drain changed the original completion receipt")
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
