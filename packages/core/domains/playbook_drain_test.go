package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookDrainWaitsForAcceptedChatToLaunchItsLaterPlaybook(t *testing.T) {
	for _, replaceHelper := range []bool{false, true} {
		t.Run(fmt.Sprintf("replacement=%v", replaceHelper), func(t *testing.T) {

			h, provider, directory := nativeManualFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");await finish({ok:true,text:"Original useful child α🐾"});`)
			var helper atomic.Pointer[j.Object]
			helper.Store(j.New("host", "old", "ready", true))
			provider.effect = func(ctx context.Context, action, _ string, input any) (any, error) {
				if action == "contextProvider" && objectValue(input).Get("provider") == "legacy-lifecycle" {
					return helper.Load(), nil
				}
				if action == "executionPlaybook" {
					return h.privateDomainCall(ctx, objectValue(input)), nil
				}
				return j.New(), nil // Controlled remaining context/display services.
			}
			h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
			accepted, release := make(chan struct{}), make(chan struct{})
			var requests atomic.Int32
			var released atomic.Bool
			finish := func() {
				if released.CompareAndSwap(false, true) {
					close(release)
				}
			}
			model := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/models" {
					jsonResponse(w, 200, []any{j.New("id", "controlled-chat", "context", 64000)})
					return
				}
				if r.URL.Path == "/api/aliases" {
					jsonResponse(w, 200, []any{})
					return
				}
				delta := j.New("content", "Original chat complete α🐾")
				if requests.Add(1) == 1 {
					close(accepted)
					select {
					case <-release:
					case <-r.Context().Done():
						return
					}
					delta = j.New("tool_calls", []any{j.New("index", 0, "id", "accepted-child", "type", "function", "function", j.New("name", "run_playbook", "arguments", `{"playbook_id":"native-queue"}`))})
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
			})))
			t.Cleanup(model.Close)
			t.Cleanup(finish)
			if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Controlled context {{CHAT_MESSAGES}}"), 0600); err != nil {
				t.Fatal(err)
			}
			if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", model.URL+"/v1", "defaultModel", "controlled-chat", "contextSize", 64000, "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			httpDone := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				w := httptest.NewRecorder()
				h.Serve(w, httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"messages":[{"role":"user","content":"Run the useful playbook"}]}`)).WithContext(ctx), "user-1", false)
				httpDone <- w
			}()
			select {
			case <-accepted:
			case <-ctx.Done():
				t.Fatal("controlled chat did not reach its accepted model request")
			}
			running, err := h.liveRuns.Running("user-1")
			if err != nil || len(running) != 1 {
				t.Fatal("public chat did not retain its canonical admission", err)
			}
			chatID := stringValue(objectValue(running[0]).Get("id"))
			drained := make(chan *j.Object, 1)
			helperHost := ""
			if replaceHelper {
				helperHost = "old"
			}
			go func() { drained <- h.playbookQueueCall(ctx, j.New("command", "drain", "helperHost", helperHost)) }()
			for !h.executionDraining.Load() && ctx.Err() == nil {
				time.Sleep(time.Millisecond)
			}
			select {
			case reply := <-drained:
				t.Fatal("drain stopped the queue before its accepted chat could launch a child", string(j.Encode(reply)))
			case <-time.After(75 * time.Millisecond):
			}
			for _, path := range []string{"/api/chat", "/api/chat/queue", "/api/chat/steer", "/api/playbook-queue", "/api/playbooks/native-queue/run", "/api/media-generations", "/api/media/original/regenerate"} {
				if reply := nativePlaybookRequest(t, h, "POST", path, `{}`, "user-1", false); reply.Code != 503 {
					t.Fatal("drain admitted a new public execution root", path, reply.Code, reply.Body.String())
				}
			}
			for _, input := range []*j.Object{
				j.New("domain", "conversations", "request", j.New("op", "autonomy", "action", "queue", "command", "accept")),
				j.New("domain", "conversations", "request", j.New("op", "job", "method", "queueRetry")),
				j.New("domain", "live-runs", "user", "user-1", "request", j.New("command", "steer", "id", chatID)),
				j.New("domain", "chat-queue", "user", "user-1", "command", "start"),
			} {
				if reply := h.privateDomainCall(ctx, input); contextNumber(reply.Get("status")) != 503 {
					t.Fatal("legacy admission bypassed native drain", string(j.Encode(input)), string(j.Encode(reply)))
				}
			}
			if replaceHelper {
				helper.Store(j.New("host", "new", "ready", true))
				if reply := h.resumeLegacyHelper(ctx, j.New("helperHost", "new")); reply.Has("error") {
					t.Fatal("ready replacement did not resume accepted work", reply)
				}
			}
			finish()
			if err := h.waitChatRun(ctx, "user-1", chatID); err != nil {
				t.Fatal(err, nativePlaybookPendingCalls(provider))
			}
			select {
			case reply := <-drained:
				if reply.Has("error") != replaceHelper {
					t.Fatal("drain was not completed or superseded as expected", string(j.Encode(reply)))
				}
			case <-ctx.Done():
				t.Fatal("accepted child was stranded", nativePlaybookPendingCalls(provider))
			}
			select {
			case reply := <-httpDone:
				if reply.Code != 200 || !strings.Contains(reply.Body.String(), "Original chat complete α🐾") {
					t.Fatal("accepted HTTP viewer lost its original answer", reply.Code, reply.Body.String())
				}
			case <-ctx.Done():
				t.Fatal("accepted HTTP viewer did not complete")
			}
			state, err := h.liveRuns.Snapshot("user-1", chatID)
			if err != nil || state.Get("status") != "done" || requests.Load() != 2 || !strings.Contains(string(j.Encode(state.Get("streamEvents"))), "Original useful child α🐾") {
				t.Fatal("draining lost the original chat/tool result", err, requests.Load(), string(j.Encode(state)))
			}
			if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
				t.Fatal("draining lost or repeated the accepted child effect", err, string(data))
			}

		})
	}
}

func TestNativePlaybookDrainKeepsAcceptedParentsAndTheirLaterChildrenAlive(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `const fs=require("node:fs");
fs.appendFileSync(playbook.dir+"/accepted", "x");
const held=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done',"--",playbook.dir+"/physical",playbook.dir+"/continue"],{encoding:"utf8"});
if(held.error||held.status!==0)throw held.error||new Error("Controlled child failed");
const file=await tool("read_file",{path:playbook.dir+"/source.txt"});
if(file!=="original file α🐾")throw new Error("Accepted parent lost its later tool: "+JSON.stringify(file));
const child=await runPlaybook("drain-child",{});
await finish({ok:true,text:"Original parent α🐾 "+child});`)
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
	if err := os.MkdirAll(filepath.Join(h.root, "users"), 0700); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(filepath.Dir(directory), "drain-child")
	if err := os.MkdirAll(child, 0700); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{
		filepath.Join(directory, "source.txt"): []byte("original file α🐾"),
		filepath.Join(child, "playbook.json"):  j.Encode(j.New("name", "Drain child", "enabled", true, "cwd", child)),
		filepath.Join(child, "playbook.js"): []byte(`require("node:fs").appendFileSync(playbook.dir+"/accepted","x");
const out=require("node:child_process").spawnSync("/bin/printf",["nested child α🐾"],{encoding:"utf8"});
if(out.error||out.status!==0)throw out.error||new Error("Controlled nested child failed");await finish({ok:true,text:out.stdout});`),
	}
	for path, data := range files {
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(directory, "continue"), []byte("cleanup"), 0600) })
	request := j.New("domain", "playbook-application", "command", "start", "user", "user-1", "public", true, "callId", "original-admission",
		"request", j.New("playbookId", "native-queue", "runId", "drain-root", "triggeringUserId", "user-1", "body", j.New()))
	admitted := h.privateDomainCall(t.Context(), request)
	if admitted.Has("error") || objectValue(admitted.Get("result")).Get("playbookRunId") != "drain-root" {
		t.Fatal("initial native admission failed", string(j.Encode(admitted)))
	}
	until := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				t.Fatal("native drain did not reach the controlled boundary")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	until(func() bool { data, _ := os.ReadFile(filepath.Join(directory, "physical")); return string(data) == "x" })
	ctx, cancel := context.WithCancel(t.Context())
	first := make(chan *j.Object, 1)
	go func() { first <- h.playbookQueueCall(ctx, j.New("command", "drain")) }()
	until(func() bool {
		return h.executionDraining.Load()
	})
	for _, path := range []string{"/api/playbooks/native-queue/run", "/api/playbook-queue"} {
		body := `{}`
		if path == "/api/playbook-queue" {
			body = `{"playbook":"native-queue"}`
		}
		if rejected := nativePlaybookRequest(t, h, "POST", path, body, "user-1", true); rejected.Code != 503 {
			t.Fatal("draining admitted another public root", path, rejected.Code, rejected.Body.String())
		}
	}
	if replay := h.privateDomainCall(t.Context(), request); !j.DeepEqual(replay, admitted) {
		t.Fatal("drain rejected its accepted admission replay", string(j.Encode(replay)))
	}
	select {
	case reply := <-first:
		t.Fatal("drain stopped before its accepted parent finished", string(j.Encode(reply)))
	default:
	}
	// A lost drain waiter cannot cancel the original work. Another waiter can
	// finish the same quiescence without replacing the writer or the dispatcher.
	cancel()
	if reply := <-first; !reply.Has("error") {
		t.Fatal("cancelled drain waiter claimed completion", string(j.Encode(reply)))
	}
	second := make(chan *j.Object, 1)
	go func() { second <- h.playbookQueueCall(t.Context(), j.New("command", "drain")) }()
	if err := os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-second:
		if reply.Has("error") || objectValue(reply.Get("result")).Get("started") != false {
			t.Fatal("accepted parent did not drain", string(j.Encode(reply)))
		}
	case <-time.After(10 * time.Second):
		for _, value := range values(provider.observations.observe(nil).Get("active")) {
			frame := objectValue(value)
			if frame.Get("domain") == "tool-invoke" || frame.Get("domain") == "playbook-application" {
				t.Log("pending tool", string(j.Encode(frame)))
			}
		}
		t.Log("queue", string(j.Encode(h.playbookQueueCall(t.Context(), j.New("command", "read")))))
		run, err := provider.runtime.Read("getPlaybookRun", "drain-root")
		t.Log("root", err, string(j.Encode(run)))
		for _, user := range []string{"user-1", "clara"} {
			metadata := h.conversations.JobCall(j.New("root", filepath.Join(h.root, "users", user, "actions"), "method", "listMetadata", "args", []any{[]any{"queued", "running", "pending"}}))
			t.Log("pending jobs", user, string(j.Encode(metadata)))
		}
		t.Fatal("accepted parent or its later child was stranded", nativePlaybookPendingCalls(provider))
	}
	run, err := provider.runtime.Read("getPlaybookRun", "drain-root")
	if err != nil || objectValue(run).Get("status") != "succeeded" {
		t.Fatal("shutdown interrupted useful parent work", err, string(j.Encode(run)))
	}
	output, err := provider.runtime.Read("getPlaybookRunOutput", "drain-root")
	if err != nil || !strings.Contains(stringValue(objectValue(output).Get("output")), "nested child α🐾") {
		t.Fatal("drain lost the original child result", err, string(j.Encode(output)))
	}
	for _, path := range []string{filepath.Join(directory, "accepted"), filepath.Join(directory, "physical"), filepath.Join(child, "accepted")} {
		if data, err := os.ReadFile(path); err != nil || string(data) != "x" {
			t.Fatal("drain repeated an accepted effect", path, string(data), err)
		}
	}
	if again := h.playbookQueueCall(t.Context(), j.New("command", "drain")); again.Has("error") || objectValue(again.Get("result")).Get("started") != false {
		t.Fatal("completed drain did not replay", string(j.Encode(again)))
	}
	if calls := provider.calls.inventory("user-1"); len(values(calls)) != 0 {
		t.Fatal("drain left unacknowledged physical work", string(j.Encode(calls)))
	}
}

func TestNativePlaybookHTTPViewerDoesNotHoldRootAdmissionOpen(t *testing.T) {
	h, _, directory := nativeManualFixture(t, `const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/accepted","x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'while [ ! -f "$1" ]; do /bin/sleep 0.01; done; printf "Original viewer output α🐾"',"--",playbook.dir+"/continue"],{encoding:"utf8"});
if(child.error||child.status!==0)throw child.error||new Error("Controlled child failed");await finish({ok:true,text:child.stdout});`)
	release := func() { _ = os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600) }
	t.Cleanup(release)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	viewer := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("POST", "/api/playbooks/native-queue/run", strings.NewReader(`{}`)).WithContext(ctx), "user-1", false)
		viewer <- w
	}()
	for {
		if data, _ := os.ReadFile(filepath.Join(directory, "accepted")); string(data) == "x" {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("HTTP workflow never reached its accepted physical child")
		}
		time.Sleep(5 * time.Millisecond)
	}
	drained := make(chan *j.Object, 1)
	go func() { drained <- h.playbookQueueCall(ctx, j.New("command", "drain")) }()
	for !h.executionDraining.Load() {
		if ctx.Err() != nil {
			t.Fatal("live HTTP replay held the admission barrier")
		}
		time.Sleep(time.Millisecond)
	}
	if rejected := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", `{}`, "user-1", true); rejected.Code != 503 {
		t.Fatal("live viewer prevented freezing new public roots", rejected.Code, rejected.Body.String())
	}
	select {
	case result := <-viewer:
		t.Fatal("draining closed a viewer before its useful output", result.Code)
	default:
	}
	release()
	select {
	case reply := <-drained:
		if reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
	case <-ctx.Done():
		t.Fatal("accepted HTTP execution failed to drain")
	}
	select {
	case reply := <-viewer:
		if reply.Code != 200 || !strings.Contains(reply.Body.String(), "Original viewer output α🐾") {
			t.Fatal("draining lost accepted replay", reply.Code, reply.Body.String())
		}
	case <-ctx.Done():
		t.Fatal("accepted HTTP viewer was stranded")
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("draining repeated the accepted HTTP workflow", err, string(data))
	}
}

func TestNativePlaybookDrainAcknowledgesKnownToolResultTypeFailures(t *testing.T) {
	for _, caught := range []bool{false, true} {
		t.Run(map[bool]string{false: "unhandled", true: "caught"}[caught], func(t *testing.T) {
			call := `await toolResult("read_file",{path:playbook.dir+"/source.txt"});`
			if caught {
				call = `try{` + call + `throw new Error("Expected structured-result failure");}catch(error){if(error.message!=='Tool "read_file" does not return a structured result')throw error;}await finish({ok:true,text:"Original caught failure"});`
			}
			h, provider, directory := nativeManualFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");`+call)
			h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
			if err := os.MkdirAll(filepath.Join(h.root, "users"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "source.txt"), []byte("Original non-structured result"), 0600); err != nil {
				t.Fatal(err)
			}
			reply := h.privateDomainCall(t.Context(), j.New("domain", "playbook-application", "command", "start", "user", "user-1", "public", true, "callId", "known-type-failure",
				"request", j.New("playbookId", "native-queue", "runId", "known-failure", "triggeringUserId", "user-1", "body", j.New())))
			if reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if reply := h.playbookQueueCall(ctx, j.New("command", "drain")); reply.Has("error") {
				t.Fatal("known helper failure stranded drain", string(j.Encode(reply)), nativePlaybookPendingCalls(provider))
			}
			run, err := provider.runtime.Read("getPlaybookRun", "known-failure")
			want := "failed"
			if caught {
				want = "succeeded"
			}
			if err != nil || objectValue(run).Get("status") != want {
				t.Fatal("helper failure changed the original run outcome", err, string(j.Encode(run)))
			}
			if !caught && !strings.Contains(stringValue(objectValue(run).Get("error")), `Tool "read_file" does not return a structured result`) {
				t.Fatal("known helper diagnostic was lost", string(j.Encode(run)))
			}
			for _, user := range []string{"user-1", "clara"} {
				if calls := provider.calls.inventory(user); len(values(calls)) > 0 {
					t.Fatal("known helper failure leaked accepted physical work", user, len(values(calls)), nativePlaybookPendingCalls(provider))
				}
			}
			if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
				t.Fatal("known failure repeated accepted work", err, string(data))
			}
		})
	}
}

func TestNativePlaybookDrainRetainsUncertainActionAndUnavailableObservations(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
	original := h.effect
	var unavailable atomic.Bool
	h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		if action == "domainObservations" && input == nil && unavailable.Load() {
			return nil, errors.New("controlled observation outage")
		}
		return original(ctx, action, user, input)
	}
	provider.observations.observe(j.New("pending", j.New("domain", "playbook-action", "user", "user-1", "callId", "uncertain-parent:action:original", "outcomeUnknown", true)))
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	finished := make(chan *j.Object, 1)
	go func() { finished <- h.playbookQueueCall(ctx, j.New("command", "drain")) }()
	// Reach an actually idle claimer: uncertainty alone must retain the drain.
	deadline := time.Now().Add(5 * time.Second)
	for {
		state := h.playbookQueueCall(t.Context(), j.New("command", "read"))
		if objectValue(state.Get("result")).Get("started") == true && objectValue(state.Get("result")).Get("pumping") == false {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("drain did not reach its controlled idle claim")
		}
		time.Sleep(5 * time.Millisecond)
	}
	select {
	case reply := <-finished:
		t.Fatal("uncertain action became a completed drain", string(j.Encode(reply)))
	case <-time.After(75 * time.Millisecond):
	}
	// A transport outage after the claimer becomes idle is also not proof that
	// the retained action disappeared. Release only after observations recover.
	unavailable.Store(true)
	provider.observations.observe(j.New("settled", "uncertain-parent:action:original"))
	select {
	case reply := <-finished:
		t.Fatal("unavailable observation became an empty drain", string(j.Encode(reply)))
	case <-time.After(75 * time.Millisecond):
	}
	unavailable.Store(false)
	if reply := <-finished; reply.Has("error") || objectValue(reply.Get("result")).Get("started") != false {
		t.Fatal("original drain did not recover", string(j.Encode(reply)))
	}
}
