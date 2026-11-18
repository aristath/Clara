package domains

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Compose the canonical store, cursor, native model and immediate tool owners.
// The only controlled effects are the HTTP model and physical process transport.
func TestNativePlaybookActionsComposeCanonicalPumpModelShellAndTool(t *testing.T) {
	for _, registered := range []bool{false, true} {
		t.Run(fmt.Sprintf("registered=%v", registered), func(t *testing.T) { nativePlaybookActionComposition(t, registered, false) })
	}
}

func TestNativePlaybookActionsRegisterNestedRunsWithTheSameOwner(t *testing.T) {
	nativePlaybookActionComposition(t, true, true)
}

func nativePlaybookActionComposition(t *testing.T, registered, nested bool) {
	f := newPlaybookPumpFixture(t, true)
	var models atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		models.Add(1)
		if !strings.Contains(string(j.Encode(input.Get("messages"))), "Question accepted shell") {
			t.Error("native prompt lost prior shell output", string(j.Encode(input)))
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Native root answer\"}}]}\n\ndata: [DONE]\n\n")
	})
	dataEffect, nativeEffect := f.pump.x.handler.effect, h.effect
	var mu sync.Mutex
	physical := map[string]*j.Object{}
	shells, commands, acknowledgements := 0, 0, 0
	modules := []string{}
	guards := map[string]string{}
	mcp := []string{}
	canonicalShellSaved := false
	events := []any{}
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "jobProvider" && (strings.Contains(stringValue(q.Get("id")), ":request:") || strings.HasSuffix(stringValue(q.Get("id")), ":playbook-javascript")) {
			return nativeEffect(ctx, action, user, args)
		}
		if action == "contextProvider" && q.Get("provider") == "playbook-transport" {
			line := stringValue(q.Get("line"))
			if strings.HasPrefix(line, "data: ") {
				event, err := j.Decode([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data: "))))
				if err != nil {
					return nil, err
				}
				mu.Lock()
				events = append(events, event)
				mu.Unlock()
			}
			return nil, nil
		}
		if action == "contextProvider" && q.Get("provider") == "agent-idle-facts" {
			return j.New("active", []any{}, "latestChatMessageAt", nil), nil
		}
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			mu.Lock()
			mcp = append(mcp, stringValue(q.Get("operation")))
			mu.Unlock()
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		if action != "jobProvider" {
			return nativeEffect(ctx, action, user, args)
		}
		mu.Lock()
		defer mu.Unlock()
		id := stringValue(q.Get("id"))
		if q.Get("command") == "list" {
			return j.New("host", "physical", "calls", []any{}), nil
		}
		if strings.Contains(id, "playbook-record:") {
			if q.Get("command") == "start" {
				for _, value := range values(objectValue(objectValue(q.Get("input")).Get("effect")).Get("operations")) {
					op := objectValue(value)
					if op.Get("method") == "recordExecutionEvent" {
						event := objectValue(values(op.Get("args"))[1])
						if event.Get("type") == "node:complete" && event.Get("id") == "shell" {
							canonicalShellSaved = true
						}
					}
				}
			}
			return dataEffect(ctx, action, user, args)
		}
		switch q.Get("command") {
		case "start":
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			if effect.Get("kind") == "playbook-guard" {
				guards[id] = stringValue(effect.Get("runId"))
				physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", nil)
				break
			}
			if effect.Get("kind") == "playbook-process" {
				var request process.Request
				if err := decode(objectValue(effect.Get("request")), &request); err != nil {
					t.Fatal(err)
				}
				if len(request.Args) == 2 && request.Args[0] == "--javascript-module" {
					executable, err := os.Executable()
					if err != nil {
						t.Fatal(err)
					}
					if request.File != executable || !request.ReplaceEnv || request.Binary {
						t.Error("helper lost actual same-binary process boundary")
					}
					controls := make(chan process.Control, 1)
					output, err := process.Run(ctx, process.Command{File: request.File, Args: request.Args, Cwd: request.Cwd, Env: request.Env, ReplaceEnv: request.ReplaceEnv, OwnDescendantSessions: request.OwnDescendantSessions, Timeout: time.Duration(contextNumber(request.TimeoutMs) * float64(time.Millisecond))}, controls, func(event process.Event) bool {
						if event.Type == "started" {
							controls <- process.Control{Type: "admit"}
						}
						return true
					})
					if err != nil {
						return nil, err
					}
					modules = append(modules, filepath.Base(request.Args[1]))
					physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", wireObject(process.Result{Stdout: string(output.Stdout), Stderr: string(output.Stderr), ExitCode: output.ExitCode, Signal: output.Signal, TimedOut: output.TimedOut, Cancelled: output.Cancelled, BufferExceeded: output.BufferExceeded}))
					break
				}
				if request.File != "/bin/echo" || !request.Binary || !request.ReplaceEnv {
					t.Error("native child lost exact process request", request.File, request.Args, request.Binary, request.ReplaceEnv)
				}
				code := 0
				output := process.Output{Stdout: []byte(request.Args[0] + "\n"), ExitCode: &code}
				commands++
				physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", wireObject(process.Result{StdoutBytes: output.Stdout, StderrBytes: output.Stderr, ExitCode: output.ExitCode, Signal: output.Signal, TimedOut: output.TimedOut, Cancelled: output.Cancelled, BufferExceeded: output.BufferExceeded}))
				break
			}
			if effect.Get("kind") != "shell" || effect.Get("command") != "printf 'accepted shell'" ||
				objectValue(effect.Get("env")).Get("CLARA_DATA_DIR") != h.root {
				t.Error("native action changed prepared shell transport", string(j.Encode(effect)))
			}
			shells++
			physical[id] = j.New("host", "physical", "status", "done", "receipt", id, "value", j.New("stdout", "accepted shell", "stderr", "", "exitCode", 0))
		case "ack":
			if runID := guards[id]; runID != "" && objectValue(f.call("getPlaybookRun", runID)).Get("status") != "succeeded" {
				t.Error("nested guard retired before child canonical completion")
			}
			if !canonicalShellSaved {
				t.Error("physical process retired before canonical completion")
			}
			acknowledgements++
			delete(physical, id)
		}
		if reply := physical[id]; reply != nil {
			return reply.Copy(), nil
		}
		return j.New("host", "physical", "status", "missing"), nil
	}
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	f.pump.x = x
	settings := objectValue(h.setting("user-1", "load", nil).Get("result"))
	f.request.Set("settings", settings)
	file := filepath.Join(h.root, "action-source.txt")
	if err := os.WriteFile(file, []byte("Native tool source"), 0600); err != nil {
		t.Fatal(err)
	}
	book := objectValue(f.request.Get("playbook"))
	dir := stringValue(book.Get("cwd"))
	book.Set("playbookDir", dir)
	files := map[string]string{
		"question.md":  "Question {{prior}}",
		"exit.mjs":     `process.stderr.write("diagnostic");process.exit(7);`,
		"env.mjs":      `process.stdout.write(JSON.stringify({removed:Object.hasOwn(process.env,"REMOVE"),nullValue:process.env.NULL}));`,
		"overflow.mjs": `process.stdout.write("x".repeat(8*1024*1024+1));`,
		"helper.mjs": `import {spawnSync} from "node:child_process";
const child=spawnSync("/bin/echo",[process.env.LITERAL],{encoding:"utf8",env:{ONLY:"explicit"}});
if(child.status!==0) throw new Error(child.stderr);
process.stdout.write(JSON.stringify({literal:child.stdout.trim(),environment:process.env.LITERAL}));`,
		"script.js": fmt.Sprintf(`const direct=require("node:child_process").spawnSync("/bin/echo",["literal; $(never-executed)"],{encoding:"utf8",env:{ONLY:"explicit"}});
if(direct.error||direct.status!==0||direct.stdout!=="literal; $(never-executed)\n")throw direct.error||new Error("Native root child changed");
await finish(undefined);
await finish(null);
let exited=false;try{await run("exit.mjs")}catch(error){exited=error.message.includes('exited with code 7: diagnostic')}
if(!exited)throw new Error("Module exit status or stderr changed");
let bounded=false;try{await run("overflow.mjs")}catch(error){bounded=error.message.includes('Command output exceeded 8 MiB')}
if(!bounded)throw new Error("Module output was not bounded");
process.env.REMOVE="inherited";
const env=JSON.parse(await run("env.mjs",{env:{REMOVE:undefined,NULL:null}}));
if(env.removed||env.nullValue!=="null")throw new Error("Undefined environment removal or explicit null changed");
const answer=await prompt("question.md",{useTools:false,reasoningEffort:undefined,temperature:undefined,context:{prior:process.env.shell}});
const agent=await tool("spawn_clara_agent",{prompt:"Question accepted shell"});
if(agent!=="Native root answer")throw new Error("Selected playbook agent was unavailable or lost its answer");
const source=%s;
let rejected=false;
try{await toolResult("read_file",{path:source});}catch(error){rejected=error.message==='Tool "read_file" does not return a structured result';}
if(!rejected)throw new Error("Raw helper result was normalized into a structured result");
const result=await toolResult("read_file",{path:source},{durable:true});
const helper=JSON.parse(await run("helper.mjs",{env:{LITERAL:"literal; $(never-executed)"}}));
console.log("Native script progress",helper.literal);
await finish({ok:true,text:answer,data:{helper,read:result.text}});`, j.Quote(file)),
	}
	if nested {
		childDir := filepath.Join(h.root, "playbooks", "native-child")
		if err := os.MkdirAll(childDir, 0700); err != nil {
			t.Fatal(err)
		}
		child := j.New("name", "Native child", "enabled", true, "cwd", dir)
		if err := os.WriteFile(filepath.Join(childDir, "playbook.json"), j.Encode(child), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(childDir, "playbook.js"), []byte(fmt.Sprintf(`await finish(await tool("read_file",{path:%s}));`, j.Quote(file))), 0600); err != nil {
			t.Fatal(err)
		}
		files["script.js"] = strings.Replace(files["script.js"], "const helper=", `const child=await runPlaybook("native-child",{source:"inherited"});
if(!child.includes("Native tool source"))throw new Error("Nested output was lost");
const helper=`, 1)
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	book.Set("steps", []any{
		j.New("id", "shell", "type", "shell", "label", "Shell", "config", j.New("command", "printf 'accepted shell'")),
		j.New("id", "prompt", "type", "prompt", "label", "Prompt", "config", j.New("prompt", "Question {{shell.output}}")),
		j.New("id", "tool", "type", "tool", "label", "Tool", "config", j.New("tool", "read_file", "args", j.New("path", file))),
		j.New("id", "script", "type", "orchestrator", "label", "Script", "file", "script.js"),
	})
	f.pump.emit = func(event *j.Object) error { events = append(events, j.Clone(event)); return nil }
	status := ""
	if registered {
		input := j.New("domain", "playbook-execution", "command", "run", "user", "user-1", "executionHost", "physical", "callId", "root-invocation", "runId", "run", "streamId", "run", "request", f.request)
		reply := h.privateDomainCall(t.Context(), input)
		if reply.Has("error") {
			t.Fatal("registered action failed", j.Encode(reply))
		}
		status = stringValue(reply.Get("result"))
		count := len(events)
		replay := h.privateDomainCall(t.Context(), input)
		if replay.Get("result") != status || len(events) != count {
			t.Fatal("registered replay repeated native execution", j.Encode(replay))
		}
	} else {
		status, err = f.pump.runNative(t.Context(), f.request)
	}
	if err != nil || status != "done" {
		t.Fatalf("native composition failed: status=%s err=%v events=%s", status, err, j.Encode(events))
	}
	if models.Load() != 3 || shells != 1 || commands != 1 || acknowledgements != 6+len(guards) {
		t.Fatal("native owners repeated or leaked work", models.Load(), shells, commands, acknowledgements)
	}
	if !slices.Equal(modules, []string{"exit.mjs", "overflow.mjs", "env.mjs", "helper.mjs"}) {
		t.Fatal("helper processes repeated or disappeared", modules)
	}
	text := string(j.Encode(events))
	if !strings.Contains(text, "Native root answer") || !strings.Contains(text, "Native tool source") {
		t.Fatal("native results did not reach canonical stream", text)
	}
	if !strings.Contains(text, "Native script progress") || !strings.Contains(text, "literal; $(never-executed)") || !strings.Contains(text, "playbook-result") {
		t.Fatal("native JavaScript helpers did not reach the actual execution stream", text)
	}
	wantMCP := []string{"acquire", "initial", "snapshot", "release"}
	if nested {
		wantMCP = []string{"acquire", "initial", "snapshot", "acquire", "initial", "snapshot", "release", "release"}
		if len(guards) != 1 || len(h.playbookRuns) != 2 {
			t.Fatal("nested execution bypassed the registered owner", guards, len(h.playbookRuns))
		}
	}
	if !slices.Equal(mcp, wantMCP) {
		t.Fatal("root MCP snapshot or lease lifetime changed", mcp)
	}
	if objectValue(f.call("getPlaybookRun", "run")).Get("status") != "succeeded" {
		t.Fatal("native actions did not settle canonical run")
	}
	observed, err := h.callback(t.Context(), "domainObservations", "user-1", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range values(objectValue(observed).Get("active")) {
		frame := objectValue(value)
		if frame.Get("domain") == "playbook-action" && strings.HasPrefix(stringValue(frame.Get("callId")), "root-invocation:action:") {
			t.Fatal("successful parent leaked a helper failure that its script handled", stringValue(frame.Get("callId")))
		}
	}
}
