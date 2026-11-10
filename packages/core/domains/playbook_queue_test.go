package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func nativePlaybookPendingCalls(provider *ExecutionProvider) []string {
	ids := []string{}
	for _, value := range values(provider.observations.observe(nil).Get("active")) {
		frame := objectValue(value)
		ids = append(ids, stringValue(frame.Get("domain"))+":"+stringValue(frame.Get("callId")))
	}
	return ids
}

func TestReplacedPlaybookOwnerRetainsTerminalReplayWithoutRepeatingEvents(t *testing.T) {
	for _, status := range []string{"done", "error", "cancelled"} {
		for _, terminal := range []bool{false, true} {
			t.Run(status+map[bool]string{false: "/running", true: "/terminal"}[terminal], func(t *testing.T) {
				var retained *j.Object
				h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, _ string, input any) (any, error) {
					if action == "contextProvider" && objectValue(input).Get("provider") == "playbook-transport" {
						retained = objectValue(j.Clone(objectValue(input).Get("stream")))
					}
					return j.New("active", []any{}), nil
				})
				defer h.Close()
				base := j.New("host", "original", "id", "accepted")
				h.playbookStreamCall(base.Copy().Merge(j.New("command", "start", "callId", "original-invocation")))
				h.playbookStreamCall(base.Copy().Merge(j.New("command", "emit", "callId", "saved", "event", j.New("type", "node:complete", "id", "saved", "output", "Original α🐾"))))
				if terminal {
					// A delivered terminal event may precede its final stream status
					// publication. Replacement must not append that event again.
					h.playbookStreamCall(base.Copy().Merge(j.New("command", "emit", "callId", "delivered", "event", j.New("type", status, "error", "Original diagnostic"))))
				}
				_, wake := h.watchPlaybookStream("original", "accepted")
				q := &nativePlaybookQueue{h: h, ctx: t.Context(), p: &playbookPump{user: "user-1", x: &executionRuntime{node: "replacement"}, frame: j.New("callId", "replacement-queue", "replacedHost", "original")}}
				if err := q.finishReplacedStream("accepted", status, "Inspect original outcome"); err != nil {
					t.Fatal(err)
				}
				select {
				case <-wake:
				default:
					t.Fatal("original viewer remained stranded on its running stream")
				}
				original, _ := h.watchPlaybookStream("original", "accepted")
				replacement, _ := h.watchPlaybookStream("replacement", "accepted")
				if original.Get("status") != status || original.Get("generation") != "original-invocation" || len(values(original.Get("events"))) != 2 || !j.DeepEqual(original, replacement) || !j.DeepEqual(retained, original) {
					t.Fatal("replacement changed the original replay or registration", string(j.Encode(original)), string(j.Encode(replacement)))
				}
				if terminal && values(original.Get("events"))[1] != streamLine(j.New("type", status, "error", "Original diagnostic")) {
					t.Fatal("replacement overwrote the delivered diagnostic")
				}
				if err := q.finishReplacedStream("accepted", status, "A later observation"); err != nil || !j.DeepEqual(retained, original) {
					t.Fatal("reconciliation replay changed events or expiry", err)
				}
			})
		}
	}
}

func TestReplacedPlaybookOwnerCannotOverwriteANewerReplayRegistration(t *testing.T) {
	publications := 0
	h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, _ string, input any) (any, error) {
		if action == "contextProvider" && objectValue(input).Get("provider") == "playbook-transport" {
			publications++
		}
		return j.New("active", []any{}), nil
	})
	defer h.Close()
	for _, host := range []string{"original", "replacement"} {
		h.playbookStreamCall(j.New("host", host, "id", "accepted", "command", "start", "callId", host+"-invocation"))
	}
	before, wake := h.watchPlaybookStream("replacement", "accepted")
	q := &nativePlaybookQueue{h: h, ctx: t.Context(), p: &playbookPump{user: "user-1", x: &executionRuntime{node: "replacement"}, frame: j.New("callId", "replacement-queue", "replacedHost", "original")}}
	if err := q.finishReplacedStream("accepted", "error", "Original interrupted outcome"); err == nil {
		t.Fatal("stale reconciliation reported success for a newer registration")
	}
	after, _ := h.watchPlaybookStream("replacement", "accepted")
	if publications != 0 || !j.DeepEqual(before, after) {
		t.Fatal("stale reconciliation overwrote the newer retained replay")
	}
	select {
	case <-wake:
		t.Fatal("stale reconciliation changed the newer viewer")
	default:
	}
}

func nativePlaybookQueueFixture(t *testing.T, source string) (*Handler, *ExecutionProvider, string) {
	t.Helper()
	root, appRoot := t.TempDir(), contextApp(t)
	provider := NewExecutionProvider(root, nil)
	h := New(root, appRoot, "user-1", provider.Call)
	t.Cleanup(func() {
		h.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			for _, user := range []string{"user-1", "clara"} {
				for _, value := range values(provider.calls.inventory(user)) {
					row := objectValue(value)
					t.Error("native queue left unacknowledged physical work", err, user, row.Get("id"), row.Get("status"))
				}
			}
		}
	})
	directory := filepath.Join(root, "playbooks", "native-queue")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(j.New("name", "Native queue", "enabled", true, "cwd", directory)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "playbook.js"), []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := h.setting("user-1", "save-device", j.New("defaultModel", "controlled-no-model-request", "llmBaseUrl", "http://127.0.0.1:1/v1", "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	prepared := provider.records([]any{playbookRecord("enqueueWorkItem", j.New("id", "accepted-run", "scheduleId", "playbook:native-queue:manual", "playbookId", "native-queue", "runAsUserId", "user-1", "inputs", j.New()))})
	if prepared.Has("failure") {
		t.Fatal(string(j.Encode(prepared)))
	}
	return h, provider, directory
}

func waitNativeQueueCompletion(t *testing.T, h *Handler, provider *ExecutionProvider) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		value, err := provider.runtime.Read("getWorkItem", "accepted-run")
		work := objectValue(value)
		if err == nil && work.Get("status") == "done" {
			return
		}
		if time.Now().After(deadline) || work.Get("status") == "error" || work.Get("status") == "cancelled" {
			state := h.playbookQueueCall(t.Context(), j.New("command", "read"))
			t.Fatal("native queue did not complete its assembled run", err, string(j.Encode(work)), string(j.Encode(state)), nativePlaybookPendingCalls(provider))
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func stopNativeQueue(t *testing.T, h *Handler, provider *ExecutionProvider) {
	t.Helper()
	stop := h.privateDomainCall(t.Context(), j.New("domain", "playbook-queue", "command", "stop"))
	if stop.Has("error") || objectValue(stop.Get("result")).Get("started") != false {
		t.Fatal("native queue did not stop", string(j.Encode(stop)))
	}
	guards, err := provider.Call(t.Context(), "playbookGuard", "user-1", j.New("op", "list"))
	if err != nil || len(values(objectValue(guards).Get("runs"))) != 0 {
		t.Fatal("completed queue retained its admission guard", err, string(j.Encode(guards)))
	}
}

func TestNativePlaybookQueueComposesOneCanonicalWriterAndNativePhysicalHost(t *testing.T) {
	h, provider, directory := nativePlaybookQueueFixture(t, `const fs=require("node:fs"); fs.appendFileSync(playbook.dir+"/accepted", "x"); await finish({ok:true,text:"Queued native result α🐾"});`)
	var starters sync.WaitGroup
	for range 4 {
		starters.Go(func() {
			if reply := h.privateDomainCall(t.Context(), j.New("domain", "playbook-queue", "command", "start")); reply.Has("error") {
				t.Error(string(j.Encode(reply)))
			}
		})
	}
	starters.Wait()
	waitNativeQueueCompletion(t, h, provider)
	output, err := provider.runtime.Read("getPlaybookRunOutput", "accepted-run")
	if err != nil || !strings.Contains(stringValue(objectValue(output).Get("output")), "Queued native result α🐾") {
		t.Fatal("native queue lost final publication", err, string(j.Encode(output)))
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("duplicate supervisor repeated the script", string(data), err)
	}
	stopNativeQueue(t, h, provider)
}

func TestNativePlaybookQueueReplacementKeepsVMChildAndPublicationIdentity(t *testing.T) {
	h, provider, directory := nativePlaybookQueueFixture(t, `const fs=require("node:fs");
fs.appendFileSync(playbook.dir+"/accepted", "x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done; printf retained',"--",playbook.dir+"/child",playbook.dir+"/continue"],{encoding:"utf8"});
if(child.error||child.status!==0)throw child.error||new Error("Native child failed");
await finish({ok:true,text:"Queued "+child.stdout+" α🐾"});`)
	if reply := h.playbookQueueCall(t.Context(), j.New("command", "start")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		data, _ := os.ReadFile(filepath.Join(directory, "child"))
		if string(data) == "x" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled child did not reach acceptance", nativePlaybookPendingCalls(provider))
		}
		time.Sleep(5 * time.Millisecond)
	}
	// Replace only the Core owner. Its native VM, exact process, runtime writer,
	// guard and raw callback arguments stay with the physical provider.
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	if reply := replacement.playbookQueueCall(t.Context(), j.New("command", "start")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	waitNativeQueueCompletion(t, replacement, provider)
	for _, name := range []string{"accepted", "child"} {
		if data, err := os.ReadFile(filepath.Join(directory, name)); err != nil || string(data) != "x" {
			t.Fatal("replacement repeated a physical effect", name, string(data), err)
		}
	}
	output, err := provider.runtime.Read("getPlaybookRunOutput", "accepted-run")
	if err != nil || !strings.Contains(stringValue(objectValue(output).Get("output")), "Queued retained α🐾") {
		t.Fatal("replacement lost the original child result", err, string(j.Encode(output)))
	}
	stopNativeQueue(t, replacement, provider)
}

func TestNativePlaybookQueueKeepsItsOriginalRecoveryWhileCanonicalStorageIsUnavailable(t *testing.T) {
	h, provider, directory := nativePlaybookQueueFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");await finish({ok:true,text:"Recovered queue"});`)
	canonical, held := filepath.Join(h.root, "playbook-runtime"), filepath.Join(h.root, "held-runtime")
	if err := os.Rename(canonical, held); err != nil {
		t.Fatal(err)
	}
	restored := false
	t.Cleanup(func() {
		if !restored {
			if err := os.Rename(held, canonical); err != nil {
				t.Error(err)
			}
		}
	})
	if reply := h.playbookQueueCall(t.Context(), j.New("command", "start")); !reply.Has("error") {
		t.Fatal("unavailable canonical inventory became successful startup")
	}
	if _, err := provider.runtime.Read("listWorkItems"); err == nil {
		t.Fatal("unavailable canonical inventory became an empty queue")
	}
	if _, err := os.Stat(canonical); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("failed startup bootstrapped replacement storage", err)
	}
	if _, err := os.Stat(filepath.Join(directory, "accepted")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("physical work ran before its canonical claim recovered", err)
	}
	h.playbookQueueMu.Lock()
	queue := h.playbookQueue
	h.playbookQueueMu.Unlock()
	if queue == nil {
		t.Fatal("startup abandoned the recovering supervisor")
	}
	queue.mu.Lock()
	started := queue.started
	queue.mu.Unlock()
	if started {
		t.Fatal("recovering queue advertised successful initialization")
	}
	if reply := h.setting("user-1", "load-device", nil); reply.Has("error") || objectValue(reply.Get("result")).Get("defaultModel") != "controlled-no-model-request" {
		t.Fatal("queue outage blocked an unrelated healthy owner", string(j.Encode(reply)))
	}
	if err := os.Rename(held, canonical); err != nil {
		t.Fatal(err)
	}
	restored = true
	// The original supervisor retries automatically; the restoring caller does
	// not have to create a replacement or manually wake it.
	waitNativeQueueCompletion(t, h, provider)
	h.playbookQueueMu.Lock()
	same := h.playbookQueue == queue
	h.playbookQueueMu.Unlock()
	if !same {
		t.Fatal("recovery replaced the original supervisor")
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("recovery lost or repeated its accepted work", string(data), err)
	}
	stopNativeQueue(t, h, provider)
}

func TestNativePlaybookQueueRecoversItsOriginalStartupAfterAnOwnerDisconnect(t *testing.T) {
	h, provider, directory := nativePlaybookQueueFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");await finish({ok:true,text:"Original startup"});`)
	var disconnected atomic.Bool
	h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		if action == "domainObservations" && disconnected.CompareAndSwap(false, true) {
			return nil, errors.New("controlled native owner disconnect before recovery")
		}
		return provider.Call(ctx, action, user, input)
	}
	h.StartPlaybooks()
	waitNativeQueueCompletion(t, h, provider)
	if !disconnected.Load() {
		t.Fatal("fixture did not interrupt startup observation")
	}
	state := h.playbookQueueCall(t.Context(), j.New("command", "read"))
	if state.Has("error") || objectValue(state.Get("result")).Get("started") != true || objectValue(state.Get("result")).Get("lastStartError") != nil {
		t.Fatal("startup recovery advertised stale state", string(j.Encode(state)))
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("startup retry repeated or lost its effect", string(data), err)
	}
	stopNativeQueue(t, h, provider)
}

func TestNativePlaybookQueueShutdownRetainsAcceptedWorkAndStaysQuiescent(t *testing.T) {
	h, provider, directory := nativePlaybookQueueFixture(t, `require("node:fs").writeFileSync(playbook.dir+"/entered","ready");await new Promise(resolve=>setTimeout(resolve,60000));require("node:fs").writeFileSync(playbook.dir+"/later","unexpected");`)
	if reply := provider.records([]any{playbookRecord("enqueueWorkItem", j.New("id", "later-run", "scheduleId", "playbook:native-queue:queue", "playbookId", "native-queue", "runAsUserId", "user-1"))}); reply.Has("failure") {
		t.Fatal(string(j.Encode(reply)))
	}
	if reply := h.playbookQueueCall(t.Context(), j.New("command", "start")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(directory, "entered")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("accepted run never reached its native VM")
		}
		time.Sleep(5 * time.Millisecond)
	}
	stopNativeQueue(t, h, provider)
	for _, command := range []string{"wake", "start"} {
		state := h.playbookQueueCall(t.Context(), j.New("command", command))
		if state.Has("error") || objectValue(state.Get("result")).Get("started") != false || objectValue(state.Get("result")).Get("pumping") != false {
			t.Fatal("quiesced supervisor admitted new work", command, string(j.Encode(state)))
		}
	}
	for method, id := range map[string]string{"getWorkItem": "accepted-run", "getPlaybookRun": "accepted-run"} {
		value, err := provider.runtime.Read(method, id)
		if err != nil || objectValue(value).Get("status") != "running" {
			t.Fatal("shutdown discarded accepted recovery work", method, err, string(j.Encode(value)))
		}
	}
	value, err := provider.runtime.Read("getWorkItem", "later-run")
	if err != nil || objectValue(value).Get("status") != "queued" {
		t.Fatal("shutdown claimed later work", err, string(j.Encode(value)))
	}
	if reply := h.playbookQueueCall(t.Context(), j.New("command", "drain")); !reply.Has("error") {
		t.Fatal("stopped observer claimed its retained accepted work was drained", string(j.Encode(reply)))
	}
	if _, err := os.Stat(filepath.Join(directory, "later")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("cancelled VM dispatched a later effect", err)
	}
}

func TestNativePlaybookQueueIgnoresAgentBusyAndLegacySchedulingMetadata(t *testing.T) {
	h, provider, directory := nativePlaybookQueueFixture(t, `require("node:fs").appendFileSync(playbook.dir+"/accepted","x");await finish({ok:true,text:"Explicit queue request"});`)
	release := h.beginAgentWork("chat", "controlled-busy-agent")
	defer release()
	if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(j.New("name", "Native queue", "enabled", true, "cwd", directory,
		"schedule", "* * * * *", "schedulePolicy", j.New("staleAfterSeconds", 1))), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := h.playbookQueueCall(t.Context(), j.New("command", "start")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	waitNativeQueueCompletion(t, h, provider)
	if len(h.nativeAgentWork()) == 0 {
		t.Fatal("fixture failed to hold the unrelated busy agent")
	}
	// Observe another complete real claim pass, rather than treating a sleep as
	// evidence that legacy schedule metadata did not create work.
	sequence := func() float64 {
		for _, value := range values(provider.observations.observe(nil).Get("active")) {
			frame := objectValue(value)
			if frame.Get("domain") == "playbook-queue" && frame.Get("phase") == "claim" && frame.Get("record") == nil {
				return contextNumber(frame.Get("recordSequence"))
			}
		}
		return 0
	}
	before := sequence()
	h.playbookQueueCall(t.Context(), j.New("command", "wake"))
	deadline := time.Now().Add(10 * time.Second)
	for sequence() <= before {
		if time.Now().After(deadline) {
			t.Fatal("native supervisor did not observe a subsequent wake")
		}
		time.Sleep(5 * time.Millisecond)
	}
	rows, err := provider.runtime.Read("listWorkItems")
	if err != nil || len(values(rows)) != 1 {
		t.Fatal("legacy schedule metadata created additional work", err, string(j.Encode(rows)))
	}
	if data, err := os.ReadFile(filepath.Join(directory, "accepted")); err != nil || string(data) != "x" {
		t.Fatal("legacy schedule or wake repeated accepted work", string(data), err)
	}
	stopNativeQueue(t, h, provider)
}

func TestNativePlaybookQueueDetachSettlesAnAcceptedIdleClaimBeforeItsObserverStops(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `throw new Error("No work was admitted");`)
	accepted, resume := make(chan struct{}), make(chan struct{})
	var held atomic.Bool
	h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		value, err := provider.Call(ctx, action, user, input)
		q := objectValue(input)
		effect := objectValue(objectValue(q.Get("input")).Get("effect"))
		if action == "jobProvider" && q.Get("command") == "start" && effect.Get("kind") == "playbook-record" {
			for _, operation := range values(effect.Get("operations")) {
				if objectValue(operation).Get("method") == "claimQueuedExecution" && held.CompareAndSwap(false, true) {
					close(accepted)
					<-resume
				}
			}
		}
		return value, err
	}
	var released sync.Once
	release := func() { released.Do(func() { close(resume) }) }
	defer release()
	h.StartPlaybooks()
	select {
	case <-accepted:
	case <-time.After(10 * time.Second):
		t.Fatal("queue never accepted its controlled idle claim")
	}
	detached := make(chan error, 1)
	go func() { detached <- h.DetachExecution(t.Context()) }()
	select {
	case <-h.playbookQueue.ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("queue did not quiesce dispatch before detaching its observer")
	}
	release()
	select {
	case err := <-detached:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("queue did not settle its accepted local publication")
	}
	if calls := provider.calls.inventory("user-1"); len(calls) != 0 {
		t.Fatal("idle Core detach stranded a canonical publication receipt", len(calls))
	}
}

func TestNativePlaybookQueueDetachPreservesUnavailablePublicationForTheNextOwner(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `throw new Error("No work was admitted");`)
	accepted := make(chan struct{})
	var held atomic.Bool
	h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		value, err := provider.Call(ctx, action, user, input)
		q := objectValue(input)
		effect := objectValue(objectValue(q.Get("input")).Get("effect"))
		if action == "jobProvider" && q.Get("command") == "start" && effect.Get("kind") == "playbook-record" {
			for _, operation := range values(effect.Get("operations")) {
				if objectValue(operation).Get("method") == "claimQueuedExecution" && held.CompareAndSwap(false, true) {
					close(accepted)
					<-ctx.Done()
					return nil, context.Cause(ctx)
				}
			}
		}
		return value, err
	}
	h.StartPlaybooks()
	select {
	case <-accepted:
	case <-time.After(10 * time.Second):
		t.Fatal("queue never accepted its controlled claim")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	detached := make(chan error, 1)
	go func() { detached <- h.DetachExecution(ctx) }()
	<-h.playbookQueue.ctx.Done()
	// End the caller's replacement budget after dispatch is quiescent. The
	// accepted native publication is retained, rather than cancelled or replayed.
	cancel()
	select {
	case err := <-detached:
		if !errors.Is(err, context.Canceled) {
			t.Fatal("replacement did not report its unavailable observation", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("unavailable publication trapped Core replacement")
	}
	if len(provider.calls.inventory("user-1")) == 0 {
		t.Fatal("replacement discarded its unacknowledged native publication")
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	replacement.StartPlaybooks()
	deadline := time.Now().Add(10 * time.Second)
	for {
		state := replacement.playbookQueueCall(t.Context(), j.New("command", "read"))
		if !state.Has("error") && objectValue(state.Get("result")).Get("started") == true {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement did not adopt the original publication", string(j.Encode(state)))
		}
		time.Sleep(5 * time.Millisecond)
	}
	stopNativeQueue(t, replacement, provider)
}
