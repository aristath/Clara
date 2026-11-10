package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookStructuredResultKeepsAttachmentsAndRejectsOrdinaryJSON(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("unexpected model request") })
	result := j.New("ok", true, "text", "Saved image", "data", j.New("asset_id", "image-1"),
		"attachments", []any{j.New("assetId", "image-1", "alt", "Clara")})
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte("await finish("+string(j.Encode(result))+");"), 0600); err != nil {
		t.Fatal(err)
	}
	status, err := f.pump.runNative(t.Context(), f.request)
	output := f.call("getPlaybookStepOutput", "run", "script")
	if err != nil || status != "done" || !j.DeepEqual(decodeToolPlaybookResult(output), result) {
		t.Fatal("structured result lost its data or image attachments", status, err, output)
	}
	for _, output := range []string{"hello", `[{"id":"reference-1"}]`, `{"ok":true,"text":"ordinary JSON"}`,
		`{"type":"playbook-result","result":{}}`, "null"} {
		if decodeToolPlaybookResult(output) != nil {
			t.Fatal("ordinary output became a structured tool result", output)
		}
	}
}

func TestNativePlaybookHelperKeepsItsOneSecondShellTimeoutError(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("unexpected model request") })
	nativePlaybookProcessTransport(t, f.pump.x.handler, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	for name, source := range map[string]string{
		"playbook.js": `await run("wait.sh", {timeoutSeconds: 1});`,
		"wait.sh":     "sleep 5",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	status, err := f.pump.runNative(t.Context(), f.request)
	run := objectValue(f.call("getPlaybookRun", "run"))
	if err != nil || status != "error" || run.Get("status") != "failed" || !strings.Contains(stringValue(run.Get("error")), "timed out after 1s") {
		t.Fatal("shell helper did not retain its original timeout error", status, err, run.Get("error"))
	}
}

func TestNativePlaybookWholeStepTimeoutKeepsItsCauseWhenShellTimeoutReturnsFirst(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("shell timeout requested inference") })
	nativePlaybookProcessTransport(t, f.pump.x.handler, nil)
	objectValue(f.request.Get("playbook")).Set("steps", []any{
		j.New("id", "slow", "type", "shell", "label", "Slow Step", "timeout", 1, "config", j.New("command", "sleep 3", "timeout", 5)),
		j.New("id", "after", "type", "shell", "config", j.New("command", "echo should-not-run")),
	})
	status, err := f.pump.runNative(t.Context(), f.request)
	run := objectValue(f.call("getPlaybookRun", "run"))
	if err != nil || status != "error" || run.Get("error") != "Step \"Slow Step\" failed: Step timed out after 1s" {
		t.Fatal("physical timeout replaced its expired whole-step cause", status, err, run.Get("error"))
	}
	if step := f.call("getPlaybookStepOutput", "run", "after"); step != nil {
		t.Fatal("whole-step timeout allowed a later action", step)
	}
}

func TestNativePlaybookReadFailureKeepsFilesystemMetadata(t *testing.T) {
	root := t.TempDir()
	h := New(root, "", "user-1", nil)
	t.Cleanup(h.Close)
	path := filepath.Join(root, "missing.md")
	_, err := h.playbookInterpret("read-text", path)
	var detail *os.PathError
	if !errors.Is(err, syscall.ENOENT) || !errors.As(err, &detail) || detail.Path != path || detail.Op != "open" || err.Error() != "ENOENT: no such file or directory, open '"+path+"'" {
		t.Fatal("native adapter discarded the template error metadata", err, detail)
	}
}

func TestNativePlaybookCachedEmptyHelpersSkipJavaScriptPreparation(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("cached helper requested inference") })
	h := f.pump.x.handler
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	name, err := h.playbookInterpret("checkpoint-name", "run", "script", "")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, ".work", stringValue(name))
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"call:0":"","call:1":""}`), 0600); err != nil {
		t.Fatal(err)
	}
	source := `let conversions=0;
	const empty=await run("must-not-execute.sh",{get env(){conversions++;throw new Error("Cached options evaluated");}});
	await finish({toJSON(){conversions++;throw new Error("Cached finish evaluated");}});
	if(empty!==""||conversions!==0)throw new Error("Cached empty result changed");
	await finish("after cached empty results");`
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	status, err := f.pump.runNative(t.Context(), f.request)
	if err != nil || status != "done" {
		t.Fatal("empty checkpoint results prepared or dispatched again", status, err, f.call("getPlaybookRun", "run"))
	}
	if output := f.call("getPlaybookStepOutput", "run", "script"); output != `{"type":"playbook-result","result":"after cached empty results"}` {
		t.Fatal("cached empty outputs or final result changed", output)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("successful canonical run left its temporary checkpoint", err)
	}
}

func TestNativePlaybookRepairsAnUndispatchedPromptWithoutUncertainIntent(t *testing.T) {
	var requests atomic.Int32
	f := nativeScriptFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		requests.Add(1)
		if !strings.Contains(string(j.Encode(input.Get("messages"))), "repaired template") {
			t.Error("repair lost the original template request", input)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"repaired\"}}]}\n\ndata: [DONE]\n\n")
	})
	h := f.pump.x.handler
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte(`let result;
try { result=await prompt("PROMPT.md",{useTools:false}); }
catch(error) {
 if(error.code!=="ENOENT"||error.syscall!=="open"||error.path!==playbook.dir+"/PROMPT.md")throw new Error("Template failure metadata lost");
 throw error;
}
await finish(result);`), 0600); err != nil {
		t.Fatal(err)
	}
	status, err := f.pump.runNative(t.Context(), f.request)
	if err != nil || status != "error" || requests.Load() != 0 || !strings.Contains(stringValue(objectValue(f.call("getPlaybookRun", "run")).Get("error")), "ENOENT") {
		t.Fatal("missing prompt dispatched a model or lost its catchable code", status, err, requests.Load())
	}
	name, err := h.playbookInterpret("checkpoint-name", "run", "script", "")
	if err != nil {
		t.Fatal(err)
	}
	checkpoint, err := os.ReadFile(filepath.Join(dir, ".work", stringValue(name)))
	if err != nil || strings.Contains(string(checkpoint), "call:0:run") {
		t.Fatal("undispatched prompt retained an uncertain intent", err, string(checkpoint))
	}
	if err := os.WriteFile(filepath.Join(dir, "PROMPT.md"), []byte("repaired template"), 0600); err != nil {
		t.Fatal(err)
	}
	f.pump = &playbookPump{x: f.pump.x, user: "user-1", frame: j.New("domain", "playbook-execution", "callId", "repaired-invocation", "runId", "run")}
	h.playbookStreamCall(j.New("host", "physical", "id", "run", "command", "start", "callId", "repair-attempt"))
	status, err = f.pump.runNative(t.Context(), f.request)
	if err != nil || status != "done" || requests.Load() != 1 {
		t.Fatal("repair failed or repeated inference", status, err, requests.Load())
	}
}

func nativeScriptFixture(t *testing.T, complete func(http.ResponseWriter, *http.Request, *j.Object)) *playbookPumpFixture {
	t.Helper()
	f := newPlaybookPumpFixture(t, true)
	h := nativeQueueFixture(t, complete)
	dataEffect, nativeEffect := f.pump.x.handler.effect, h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "jobProvider" && strings.Contains(stringValue(objectValue(args).Get("id")), "playbook-record:") {
			return dataEffect(ctx, action, user, args)
		}
		return nativeEffect(ctx, action, user, args)
	}
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	f.pump.x = x
	f.request.Set("settings", h.setting("user-1", "load", nil).Get("result"))
	f.request.Set("ignoreAgentIdle", true)
	book := objectValue(f.request.Get("playbook"))
	dir := stringValue(book.Get("cwd"))
	book.Set("playbookDir", dir)
	book.Set("steps", []any{j.New("id", "script", "type", "orchestrator", "file", "playbook.js")})
	return f
}

func TestNativePlaybookUncertainHelperKeepsItsJavaScriptFlag(t *testing.T) {
	var models atomic.Int32
	f := nativeScriptFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		models.Add(1)
		fmt.Fprint(w, "data: [DONE]\n\n")
	})
	h := f.pump.x.handler
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	name, err := h.playbookInterpret("checkpoint-name", "run", "script", "")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, ".work", stringValue(name))
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"call:0:run":"started"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte(`try { await prompt("MUST-NOT-BE-READ.md",{useTools:false}); }
catch(error) { if(error.outcomeUnknown!==true)throw new Error("Uncertain outcome flag lost"); throw error; }`), 0600); err != nil {
		t.Fatal(err)
	}
	status, err := f.pump.runNative(t.Context(), f.request)
	checkpoint, readErr := os.ReadFile(path)
	failure := stringValue(objectValue(f.call("getPlaybookRun", "run")).Get("error"))
	if err != nil || readErr != nil || status != "error" || models.Load() != 0 || !strings.Contains(string(checkpoint), "call:0:run") || !strings.Contains(failure, "uncertain") || strings.Contains(failure, "flag lost") {
		t.Fatal("uncertain helper lost its JS metadata/intent or repeated inference", status, err, readErr, models.Load(), failure, string(checkpoint))
	}
}

func TestNativePlaybookPhysicalFailuresKeepTheirUncertainOutcome(t *testing.T) {
	for _, method := range []string{"rethrow", "wrapped", "tool"} {
		t.Run(method, func(t *testing.T) {
			f := nativeScriptFixture(t, func(_ http.ResponseWriter, _ *http.Request, _ *j.Object) {
				t.Error("module failure unexpectedly requested a model")
			})
			h := f.pump.x.handler
			original := h.effect
			calls := map[string]*j.Object{}
			starts, acknowledgements := 0, 0
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				id := stringValue(q.Get("id"))
				if action != "jobProvider" || strings.Contains(id, "playbook-record:") || strings.HasSuffix(id, ":playbook-javascript") {
					return original(ctx, action, user, args)
				}
				switch q.Get("command") {
				case "list":
					rows := []any{}
					for _, reply := range calls {
						rows = append(rows, reply.Copy())
					}
					return j.New("host", "physical", "calls", rows), nil
				case "start":
					kind := "playbook-process"
					if method == "tool" {
						kind = "shell"
					}
					if objectValue(objectValue(q.Get("input")).Get("effect")).Get("kind") != kind {
						t.Error("unexpected physical effect", string(j.Encode(q)))
					}
					starts++
					calls[id] = j.New("id", id, "input", q.Get("input"), "host", "physical", "status", "done", "receipt", id, "failure", j.New("message", "physical outcome uncertain", "outcomeUnknown", true))
				case "ack":
					acknowledgements++
					delete(calls, id)
				}
				if reply := calls[id]; reply != nil {
					return reply.Copy(), nil
				}
				return j.New("host", "physical", "status", "missing"), nil
			}
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			module := `import {spawnSync} from "node:child_process";
const result=spawnSync("/bin/unused",[],{encoding:"utf8"});
if(result.error) throw result.error;`
			if method == "wrapped" {
				module = strings.Replace(module, "throw result.error", "throw new Error(result.stderr||result.error.message)", 1)
			}
			invoke := `await run("helper.mjs")`
			if method == "tool" {
				invoke = `await tool("run_shell",{command:"unused"})`
			}
			for name, content := range map[string]string{
				"helper.mjs": module,
				"playbook.js": `try { ` + invoke + `; }
catch(error) { if(error.outcomeUnknown!==true)throw new Error("Physical uncertainty flag lost"); throw error; }`,
			} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			for attempt := 0; attempt < 2; attempt++ {
				if attempt > 0 {
					f.pump = &playbookPump{x: f.pump.x, user: "user-1", frame: j.New("domain", "playbook-execution", "callId", "retry-invocation", "runId", "run")}
					h.playbookStreamCall(j.New("host", "physical", "id", "run", "command", "start", "callId", "retry-attempt"))
				}
				status, err := f.pump.runNative(t.Context(), f.request)
				name, nameErr := h.playbookInterpret("checkpoint-name", "run", "script", "")
				checkpoint, readErr := os.ReadFile(filepath.Join(dir, ".work", stringValue(name)))
				failure := stringValue(objectValue(f.call("getPlaybookRun", "run")).Get("error"))
				if err != nil || nameErr != nil || readErr != nil || status != "error" || !strings.Contains(failure, "uncertain") || strings.Contains(failure, "flag lost") || !strings.Contains(string(checkpoint), "call:0:run") || starts != 1 || acknowledgements != 0 || len(calls) != 1 {
					t.Fatalf("attempt %d lost uncertainty or repeated/released its process: status=%s err=%v name=%v read=%v starts=%d acks=%d retained=%d failure=%s checkpoint=%s", attempt, status, err, nameErr, readErr, starts, acknowledgements, len(calls), failure, checkpoint)
				}
			}
		})
	}
}
