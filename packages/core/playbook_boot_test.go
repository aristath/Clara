package core

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Exercise the application entry's automatic queue startup with the production
// retained role. Neither child has Node (or any other program) on PATH.
func TestNativePlaybookBootAndCoreLossWithoutNode(t *testing.T) {
	testNativePlaybookBoot(t, "core-loss")
}

func TestNativePlaybookExecutionShutdownDrainsUsefulWorkWithoutNode(t *testing.T) {
	testNativePlaybookBoot(t, "drain")
}

func TestNativePlaybookStorageGuardsSurviveExecutionOwnerLossWithoutNode(t *testing.T) {
	testNativePlaybookBoot(t, "runtime-loss")
}

func TestNativePlaybookActiveExecutionOwnerLossDoesNotRepeatAcceptedEffectsWithoutNode(t *testing.T) {
	testNativePlaybookBoot(t, "active-owner-loss")
}

func TestNativePlaybookBundledHelpersAndGenerationWithoutNode(t *testing.T) {
	for _, family := range []string{"identity", "references", "image", "video"} {
		t.Run(family, func(t *testing.T) { testNativePlaybookBoot(t, "generation:"+family) })
	}
}

func testNativePlaybookBoot(t *testing.T, mode string) {
	t.Helper()
	drain := mode == "drain"
	activeLoss := mode == "active-owner-loss"
	family, generation := strings.CutPrefix(mode, "generation:")
	app, home, noPrograms := t.TempDir(), t.TempDir(), t.TempDir()
	modelAccepted, modelRelease := make(chan struct{}), make(chan struct{})
	var modelRequests atomic.Int32
	var releaseOnce sync.Once
	releaseModel := func() { releaseOnce.Do(func() { close(modelRelease) }) }
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/token-count" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"tokens":128,"contextWindow":200000}`)
			return
		}
		if modelRequests.Add(1) != 1 {
			t.Error("Core replacement repeated selector inference")
		}
		data, err := io.ReadAll(r.Body)
		value, decodeErr := j.Decode(data)
		params := obj(value)
		if err != nil || decodeErr != nil || r.URL.Path != "/v1/chat/completions" || params.Get("model") != "subconcious" || params.Get("stream") != false || obj(params.Get("chat_template_kwargs")).Get("enable_thinking") != false || !strings.Contains(string(data), "Original selector α🐾") {
			t.Error("Node-free selector request changed", err, decodeErr, r.URL.Path, string(data))
		}
		close(modelAccepted)
		<-modelRelease
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"native-selector","model":"subconcious-fixture","choices":[{"message":{"role":"assistant","content":"REF2, REF1"},"finish_reason":"stop"}]}`)
	}))
	defer model.Close()
	defer releaseModel()
	root := filepath.Join(home, ".clara")
	book := filepath.Join(root, "playbooks", "boot")
	nested := filepath.Join(root, "playbooks", "boot-child")
	for _, path := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared"), filepath.Join(root, "scratchpad", "user-1"), filepath.Join(root, "users", "user-1", "presence"), book, nested} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	repository, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(repository, "data"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != "runtime.json" {
			if err := os.Symlink(filepath.Join(repository, "data", entry.Name()), filepath.Join(app, "data", entry.Name())); err != nil {
				t.Fatal(err)
			}
		}
	}
	files := map[string][]byte{
		filepath.Join(app, "data/runtime.json"):     []byte(`{"server":{"hostname":"127.0.0.1","port":0,"defaultUserId":"user-1"}}`),
		filepath.Join(root, "shared/settings.json"): j.Encode(j.New("defaultModel", "controlled-no-model", "llmBaseUrl", model.URL+"/v1", "llmApiKey", "fixture", "mcpServers", []any{}, "memoryContext", j.New("enabled", false))),
		filepath.Join(book, "playbook.json"):        j.Encode(j.New("name", "Boot workflow", "runAs", "caller", "cwd", book)),
		filepath.Join(nested, "playbook.json"):      j.Encode(j.New("name", "Boot child", "runAs", "caller", "cwd", nested)),
		filepath.Join(nested, "playbook.js"): []byte(`require("node:fs").appendFileSync(playbook.dir+"/ordinary","x");
const child=require("node:child_process").spawnSync("/bin/printf",["Nested α🐾"],{encoding:"utf8"});if(child.error||child.status!==0)throw child.error||new Error("Controlled nested child failed");await finish({ok:true,text:child.stdout});`),
		filepath.Join(root, "scratchpad", "user-1", "original.json"):                      []byte(`{"original": malformed}`),
		filepath.Join(root, "users", "user-1", "presence", strings.Repeat("a", 64)+".md"): []byte("---\n" + string(j.Encode(j.New("id", strings.Repeat("a", 64), "created_at", "Fri, 06 Nov 2026 12:00:00 GMT"))) + "\n---\nOriginal presence α🐾"),
		filepath.Join(book, "playbook.js"): []byte(`const fs=require("node:fs"); fs.appendFileSync(playbook.dir+"/ordinary", "x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done; printf "Retained α🐾"',"--",playbook.dir+"/physical",playbook.dir+"/continue"],{encoding:"utf8"});
if(child.error||child.status!==0)throw child.error||new Error("Controlled child failed");
const malformed='{"original": malformed}';
const diagnostic='Unexpected token \'m\', ..."riginal": malformed}" is not valid JSON';
let localError;try{JSON.parse(malformed)}catch(error){localError=error;}
if(!(localError instanceof SyntaxError)||localError.message!==diagnostic)throw new Error("Native JSON.parse diagnostic changed: "+localError);
let toolError;try{await toolResult("scratchpad_json_read",{path:"original.json"})}catch(error){toolError=error;}
if(!toolError||toolError.message!==diagnostic)throw new Error("Native tool JSON diagnostic changed: "+toolError);
const presence=await toolResult("presence_read",{id:"a".repeat(64)});
if(!presence.ok||presence.data.entry.text!=="Original presence α🐾")throw new Error("Native legacy presence changed: "+JSON.stringify(presence));
const selected=await toolResult("select_identity_references",{prompt:"Original selector α🐾"});
if(!selected.ok)throw new Error(selected.text);const nested=await runPlaybook("boot-child",{});await finish({ok:true,text:child.stdout+" "+selected.data.output+" "+nested});`),
	}
	if activeLoss {
		files[filepath.Join(book, "playbook.js")] = append([]byte(`await run("saved.mjs");`), files[filepath.Join(book, "playbook.js")]...)
		files[filepath.Join(book, "saved.mjs")] = []byte(`process.stdout.write("Saved original α🐾");`)
	}
	verifyGeneration := func() {}
	if generation {
		source, verify := prepareNativeGenerationBoot(t, family, root, app, repository, noPrograms, files)
		verifyGeneration = verify
		path := filepath.Join(book, "playbook.js")
		files[path] = []byte(strings.Replace(string(files[path]), `const nested=await runPlaybook("boot-child",{});`, source+`const nested=JSON.stringify(`+family+`);`, 1))
	}
	for path, data := range files {
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	start := func(name string, args ...string) (*exec.Cmd, <-chan error) {
		t.Helper()
		command := exec.Command(executable, args...)
		command.Dir = app
		for _, value := range os.Environ() {
			if !strings.HasPrefix(value, "HOME=") && !strings.HasPrefix(value, "PATH=") {
				command.Env = append(command.Env, value)
			}
		}
		command.Env = append(command.Env, "HOME="+home, "PATH="+noPrograms)
		log, err := os.Create(filepath.Join(app, name+".log"))
		if err != nil {
			t.Fatal(err)
		}
		command.Stdout, command.Stderr = log, log
		if err := command.Start(); err != nil {
			log.Close()
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { err := command.Wait(); log.Close(); done <- err; close(done) }()
		t.Cleanup(func() {
			_ = command.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error(name, "did not drain the controlled fixture")
				_ = command.Process.Kill()
				<-done
			}
			if t.Failed() {
				data, _ := os.ReadFile(filepath.Join(app, name+".log"))
				t.Log(name, string(data))
			}
		})
		return command, done
	}
	execution, executionFinished := start("execution", "--execution-provider")
	owner, finished := start("first-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	// Release the controlled child even if an assertion fails before restart.
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(book, "continue"), []byte("continue"), 0600) })
	endpoint := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	core := &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}
	until := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				t.Fatal("native boot/replacement did not reach its expected boundary")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	call := func(action string, args any) (*j.Object, error) {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		value, err := CallLegacyEffect(ctx, endpoint, "", action, "user-1", args)
		return obj(value), err
	}
	until(func() bool {
		reply, err := callOwnerDomain(t.Context(), core, j.New("domain", "playbook-queue", "command", "read"))
		return err == nil && obj(reply.Get("result")).Get("started") == true
	})
	inventory, err := call("jobProvider", j.New("command", "list"))
	if err != nil {
		t.Fatal(err)
	}
	host := inventory.Get("host")
	replaceExecution := func() {
		// Core remains alive with its positive inventory while the actual
		// physical writer is killed. Its replacement cannot bootstrap a known
		// unavailable directory as a new empty runtime.
		if err := execution.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		<-executionFinished
		canonical := filepath.Join(root, "playbook-runtime")
		held := canonical + "-held"
		if err := os.Rename(canonical, held); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := os.Stat(held); err == nil {
				_ = os.Rename(held, canonical)
			}
		})
		execution, executionFinished = start("replacement-execution", "--execution-provider")
		t.Cleanup(func() {
			// Stop the controlled observer before its retained role if an
			// assertion fails while replacement work is still queued.
			_ = owner.Process.Signal(syscall.SIGTERM)
			select {
			case <-finished:
			case <-time.After(5 * time.Second):
				_ = owner.Process.Kill()
				<-finished
			}
		})
		until(func() bool {
			reply, err := call("jobProvider", j.New("command", "list"))
			return err == nil && reply.Get("host") != host
		})
		if value, err := call("playbookRuntime", j.New("method", "listWorkItems", "args", []any{})); err == nil {
			t.Fatal("replacement writer interpreted unavailable accepted work as empty", string(j.Encode(value)))
		}
		if _, err := os.Stat(canonical); !os.IsNotExist(err) {
			t.Fatal("replacement writer recreated its known missing source", err)
		}
		if err := os.Rename(held, canonical); err != nil {
			t.Fatal(err)
		}
	}
	admitted, err := callOwnerDomain(t.Context(), core, j.New("domain", "playbook-application", "command", "start", "user", "user-1", "callId", "boot-admission", "request", j.New("playbookId", "boot", "runId", "boot-run", "triggeringUserId", "user-1", "body", j.New())))
	if err != nil || admitted.Has("error") {
		t.Fatal("native application did not admit the run", err, string(j.Encode(admitted)))
	}
	until(func() bool {
		data, _ := os.ReadFile(filepath.Join(book, "physical"))
		if string(data) == "x" {
			return true
		}
		work, err := call("playbookRuntime", j.New("method", "getWorkItem", "args", []any{"boot-run"}))
		if err == nil && work.Get("status") == "error" {
			t.Fatal("native workflow failed before its controlled physical child", string(j.Encode(work)))
		}
		return false
	})
	if drain {
		if err := execution.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		until(func() bool {
			reply, err := callOwnerDomain(t.Context(), core, j.New("domain", "playbook-application", "command", "start", "public", true, "user", "user-1", "callId", "rejected-admission", "request", j.New("playbookId", "boot", "runId", "rejected-run", "body", j.New())))
			return err == nil && reply.Get("status") == float64(503)
		})
	} else {
		if err := owner.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		<-finished
		owner, finished = start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
		until(func() bool {
			reply, err := callOwnerDomain(t.Context(), core, j.New("domain", "playbook-queue", "command", "read"))
			return err == nil && obj(reply.Get("result")).Get("started") == true
		})
	}
	if err := os.WriteFile(filepath.Join(book, "continue"), []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-modelAccepted:
	case <-time.After(10 * time.Second):
		t.Fatal("Node-free playbook did not reach its selector model")
	}
	if drain {
		// SIGTERM must leave the accepted VM and its later model request alive.
		// Raw admission closes only after the original parent settles.
		select {
		case err := <-executionFinished:
			t.Fatal("execution shutdown interrupted the accepted parent", err)
		default:
		}
		reply, err := call("jobProvider", j.New("command", "list"))
		if err != nil || reply.Get("stopping") != false || len(reply.Get("calls").([]any)) == 0 {
			t.Fatal("raw admission closed before useful children finished", err, string(j.Encode(reply)))
		}
	} else {
		// Replace Core again while the retained owner holds a real model
		// connection. The accepted request and its result must survive.
		if err := owner.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		<-finished
		owner, finished = start("model-replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
		until(func() bool {
			reply, err := callOwnerDomain(t.Context(), core, j.New("domain", "playbook-queue", "command", "read"))
			return err == nil && obj(reply.Get("result")).Get("started") == true
		})
	}
	if activeLoss {
		replaceExecution()
	}
	if generation {
		t.Cleanup(func() {
			if !t.Failed() {
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			pending, err := CallLegacyEffect(ctx, endpoint, "", "domainObservations", "user-1", nil)
			t.Log("generation pending", err, string(j.Encode(pending)))
			work, err := CallLegacyEffect(ctx, endpoint, "", "playbookRuntime", "user-1", j.New("method", "listPlaybookRuns", "args", []any{float64(20)}))
			t.Log("generation runs", err, string(j.Encode(work)))
		})
	}
	releaseModel()
	if family == "references" {
		// Reference planning contains another complete identity workflow. Prove
		// that child's durable completion before waiting for its parent, using
		// the same bounded wait for each actual execution boundary.
		until(func() bool {
			value, err := CallLegacyEffect(t.Context(), endpoint, "", "playbookRuntime", "user-1", j.New("method", "listPlaybookRuns", "args", []any{float64(20)}))
			if err != nil {
				return false
			}
			runs, _ := value.([]any)
			for _, value := range runs {
				run := obj(value)
				if run.Get("playbookId") == "identity-seeds" && run.Get("status") == "succeeded" {
					return true
				}
			}
			return false
		})
	}
	if drain {
		select {
		case err := <-executionFinished:
			if err != nil {
				t.Fatal("native execution did not finish its useful drain", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("native execution retained settled work indefinitely")
		}
		if err := owner.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		<-finished
		// Open canonical storage only after the original writer and observer
		// have exited. There is never a second live runtime writer.
		runtime := playbooks.NewRuntime(filepath.Join(root, "playbook-runtime"))
		defer runtime.Close()
		call = func(action string, args any) (*j.Object, error) {
			if action != "playbookRuntime" {
				t.Fatal("unexpected offline fixture call", action)
			}
			q := obj(args)
			value, err := runtime.Read(j.String(q.Get("method")), q.Get("args").([]any)...)
			return obj(value), err
		}
	}
	until(func() bool {
		reply, err := call("playbookRuntime", j.New("method", "getWorkItem", "args", []any{"boot-run"}))
		want := "done"
		if activeLoss {
			want = "error"
		}
		if err == nil && reply.Get("status") != want && (reply.Get("status") == "error" || reply.Get("status") == "cancelled") {
			run, _ := call("playbookRuntime", j.New("method", "getPlaybookRun", "args", []any{"boot-run"}))
			t.Fatal("native workflow completed with an unexpected outcome", string(j.Encode(reply)), string(j.Encode(run)))
		}
		return err == nil && reply.Get("status") == want
	})
	output, err := call("playbookRuntime", j.New("method", "getPlaybookRunOutput", "args", []any{"boot-run"}))
	if err != nil || modelRequests.Load() != 1 || !activeLoss && (!strings.Contains(j.String(output.Get("output")), "Retained α🐾 REF2, REF1") || !generation && !strings.Contains(j.String(output.Get("output")), "Nested α🐾")) {
		t.Fatal("replacement lost the accepted output", err, string(j.Encode(output)))
	}
	if activeLoss {
		run, err := call("playbookRuntime", j.New("method", "getPlaybookRun", "args", []any{"boot-run"}))
		if err != nil || run.Get("status") != "interrupted" || !strings.Contains(j.String(run.Get("error")), "inspect their original outcomes") {
			t.Fatal("lost accepted effect was not retained as an explicit interruption", err, string(j.Encode(run)))
		}
		until(func() bool {
			stream, err := call("contextProvider", j.New("provider", "playbook-stream", "id", "boot-run"))
			return err == nil && obj(stream.Get("stream")).Get("status") == "error" && strings.Contains(strings.ToLower(string(j.Encode(stream.Get("stream")))), "inspect")
		})
		checkpoints, err := os.ReadDir(filepath.Join(book, ".work"))
		if err != nil {
			t.Fatal(err)
		}
		saved := false
		for _, entry := range checkpoints {
			data, _ := os.ReadFile(filepath.Join(book, ".work", entry.Name()))
			saved = saved || strings.Contains(string(data), "Saved original α🐾")
		}
		if !saved {
			t.Fatal("execution loss discarded a completed helper's original output")
		}
	}
	if !drain {
		until(func() bool {
			reply, err := call("jobProvider", j.New("command", "list"))
			return err == nil && (reply.Get("host") == host || activeLoss) && len(reply.Get("calls").([]any)) == 0
		})
	}
	if mode == "runtime-loss" || activeLoss {
		if !activeLoss {
			replaceExecution()
		}
		recovered, err := call("playbookRuntime", j.New("method", "getPlaybookRunOutput", "args", []any{"boot-run"}))
		if err != nil || !j.DeepEqual(recovered, output) || modelRequests.Load() != 1 {
			t.Fatal("replacement lost the original accepted canonical output", err, string(j.Encode(recovered)))
		}
		fresh := filepath.Join(root, "playbooks", "after-owner-loss")
		if err := os.MkdirAll(fresh, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(fresh, "playbook.json"), j.Encode(j.New("name", "After owner loss", "runAs", "caller", "cwd", fresh)), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(fresh, "playbook.js"), []byte(`require("node:fs").appendFileSync(playbook.dir+"/accepted","x");const child=require("node:child_process").spawnSync("/bin/printf",["New owner α🐾"],{encoding:"utf8"});if(child.error||child.status!==0)throw child.error||new Error("Fresh controlled child failed");await finish({ok:true,text:child.stdout});`), 0600); err != nil {
			t.Fatal(err)
		}
		admitted, err := callOwnerDomain(t.Context(), core, j.New("domain", "playbook-application", "command", "start", "user", "user-1", "callId", "after-owner-loss-admission", "request", j.New("playbookId", "after-owner-loss", "runId", "after-owner-loss-run", "triggeringUserId", "user-1", "body", j.New())))
		if err != nil || admitted.Has("error") {
			t.Fatal("replacement could not admit fresh work", err, string(j.Encode(admitted)))
		}
		until(func() bool {
			work, err := call("playbookRuntime", j.New("method", "getWorkItem", "args", []any{"after-owner-loss-run"}))
			return err == nil && work.Get("status") == "done"
		})
		freshOutput, err := call("playbookRuntime", j.New("method", "getPlaybookRunOutput", "args", []any{"after-owner-loss-run"}))
		if err != nil || !strings.Contains(j.String(freshOutput.Get("output")), "New owner α🐾") {
			t.Fatal("replacement dispatcher lost fresh execution", err)
		}
		if data, err := os.ReadFile(filepath.Join(fresh, "accepted")); err != nil || string(data) != "x" {
			t.Fatal("replacement dispatcher duplicated fresh work", err, string(data))
		}
		until(func() bool {
			reply, err := call("jobProvider", j.New("command", "list"))
			return err == nil && len(reply.Get("calls").([]any)) == 0
		})
		if err := owner.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		<-finished
		if err := execution.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-executionFinished:
			if err != nil {
				t.Fatal("replacement execution owner did not settle", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("replacement retained already acknowledged work")
		}
	}
	for _, name := range []string{"ordinary", "physical"} {
		if data, err := os.ReadFile(filepath.Join(book, name)); err != nil || string(data) != "x" {
			t.Fatal("replacement repeated an accepted effect", name, string(data), err)
		}
	}
	if data, err := os.ReadFile(filepath.Join(nested, "ordinary")); activeLoss || generation {
		if !os.IsNotExist(err) {
			t.Fatal("workflow dispatched an unexpected later child", string(data), err)
		}
	} else if err != nil || string(data) != "x" {
		t.Fatal("replacement or drain repeated the nested child", string(data), err)
	}
	verifyGeneration()
}
