package core

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	javascript "github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMain(m *testing.M) {
	if handled, err := ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func TestJavaScriptPlaybookWorkerKeepsLazyPreparationConcurrencyAndValues(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "playbook.js")
	source := `const fs=require("node:fs"); fs.appendFileSync("counter","x");
	const original={toString(){fs.appendFileSync("unexpected-coercion","x");throw new Error("Exception must not be formatted");}};
	try { await finish({toJSON(){throw original}}); throw new Error("Preparation unexpectedly succeeded"); }
	catch(error) { if(error!==original) throw new Error("Preparation exception identity lost"); }
	const first=tool("first",{"\ud800":NaN,negative:-0,infinite:Infinity});
	const second=run("second");
	await Promise.all([first,second]);`
	if err := os.WriteFile(file, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, executable, "--javascript-playbook")
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var diagnostic bytes.Buffer
	command.Stderr = &diagnostic
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stdin.Close(); command.Process.Kill(); command.Wait() })
	send := func(frame *j.Object) {
		t.Helper()
		if _, err := fmt.Fprintln(stdin, javascript.WorkerFrame(frame)); err != nil {
			t.Fatal(err)
		}
	}
	decoder := json.NewDecoder(stdout)
	read := func(kind string) *j.Object {
		t.Helper()
		var event struct {
			Type, Data string
			PID        int
			Birth      string
		}
		if err := decoder.Decode(&event); err != nil {
			t.Fatalf("%v; %s", err, diagnostic.String())
		}
		if event.Type != kind {
			t.Fatalf("expected %s, got %+v", kind, event)
		}
		if kind == "started" {
			if event.PID != command.Process.Pid || event.Birth == "" {
				t.Fatal("missing physical identity", event)
			}
			return nil
		}
		value, err := javascript.ReadWorkerFrame(event.Data)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	send(j.New("filename", file, "cwd", root, "directory", root, "env", j.New(), "playbook", j.New("dir", root)))
	read("started")
	if _, err := os.Stat(filepath.Join(root, "counter")); !os.IsNotExist(err) {
		t.Fatal("script ran before admission", err)
	}
	send(j.New("type", "admit"))
	first := read("call")
	if first.Get("id") != "call:0" || first.Get("method") != "finish" {
		t.Fatal(first)
	}
	for range 2 {
		send(j.New("type", "prepare", "id", "call:0"))
		if prepared := read("prepared"); prepared.Get("failure") == nil {
			t.Fatal("expected preparation exception", prepared)
		}
	}
	send(j.New("type", "return", "id", "call:0", "preparationFailed", true))
	methods := map[string]string{}
	for range 2 {
		call := read("call")
		methods[call.Get("id").(string)] = call.Get("method").(string)
	}
	if methods["call:1"] != "tool" || methods["call:2"] != "run" {
		t.Fatal("concurrent calls were serialized", methods)
	}
	send(j.New("type", "prepare", "id", "call:1"))
	prepared := read("prepared").Get("arguments").(*j.Object)
	args := prepared.Get("args").([]any)
	values := args[1].(*j.Object)
	loneValue, err := j.Decode([]byte(`"\ud800"`))
	if err != nil {
		t.Fatal(err)
	}
	lone := loneValue.(string)
	if !math.IsNaN(values.Get(lone).(float64)) || !math.Signbit(values.Get("negative").(float64)) || !math.IsInf(values.Get("infinite").(float64), 1) {
		t.Fatal("callback values changed in transport", prepared)
	}
	send(j.New("type", "return", "id", "call:2", "value", "second", "output", "second"))
	send(j.New("type", "return", "id", "call:1", "value", "first", "output", "first"))
	if result := read("result"); result.Get("failure") != nil || result.Get("output") != "first" {
		t.Fatal("lost callback completion order", result)
	}
	stdin.Close()
	if err := command.Wait(); err != nil {
		t.Fatalf("%v; %s", err, diagnostic.String())
	}
	if value, err := os.ReadFile(filepath.Join(root, "counter")); err != nil || string(value) != "x" {
		t.Fatal("root effect was repeated", string(value), err)
	}
	if _, err := os.Stat(filepath.Join(root, "unexpected-coercion")); !os.IsNotExist(err) {
		t.Fatal("caught exception was unexpectedly formatted", err)
	}
}

func javascriptUtilityCommand(t *testing.T, root, source string, args ...string) *exec.Cmd {
	t.Helper()
	filename := filepath.Join(root, "helper.mjs")
	if err := os.WriteFile(filename, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	command := exec.CommandContext(ctx, executable, append([]string{"--javascript-module", filename}, args...)...)
	command.Dir = root
	return command
}

func TestJavaScriptUtilityRunsNestedHelpersBeforeApplicationStartup(t *testing.T) {
	root := t.TempDir()
	child := `import {appendFileSync} from "node:fs";
		import {spawnSync} from "node:child_process";
		appendFileSync("counter", "x");
		const shell = spawnSync("/bin/sh", ["-c", 'printf "%s" "$VALUE"'], {env: {VALUE: "shell"}, encoding: "utf8"});
		if (shell.error || shell.status !== 0) throw shell.error || new Error(shell.stderr);
		console.log(JSON.stringify({shell: shell.stdout, input: process.env.INPUT, removed: process.env.REMOVED === undefined,
			args: process.argv.slice(2), executable: process.execPath, cwd: process.cwd()}));`
	if err := os.WriteFile(filepath.Join(root, "child.mjs"), []byte(child), 0o600); err != nil {
		t.Fatal(err)
	}
	command := javascriptUtilityCommand(t, root, `import {spawnSync} from "node:child_process";
		const child = spawnSync(process.execPath, ["child.mjs", ...process.argv.slice(2)],
			{env: {...process.env, REMOVED: undefined}, encoding: "utf8"});
		if (child.error || child.status !== 0) throw child.error || new Error(child.stderr);
		JSON.parse(child.stdout);
		process.stdout.write(child.stdout);
		process.stderr.write("diagnostic");`, "two words", "α")
	command.Env = []string{"INPUT=from script input", "REMOVED=parent"}
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	if err := command.Run(); err != nil {
		t.Fatalf("%v; %s", err, stderr.String())
	}
	var result struct {
		Shell, Input, Executable, Cwd string
		Removed                       bool
		Args                          []string
	}
	if err := json.Unmarshal(stdout.Bytes(), &result); err != nil {
		t.Fatalf("%v; stdout: %s", err, stdout.String())
	}
	if result.Shell != "shell" || result.Input != "from script input" || !result.Removed || result.Cwd != root ||
		result.Executable != command.Path || !reflect.DeepEqual(result.Args, []string{"two words", "α"}) || stderr.String() != "diagnostic" {
		t.Fatalf("result: %+v; stderr: %s", result, stderr.String())
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 3 {
		t.Fatalf("unexpected application files: %v; %v", entries, err)
	}
	if data, err := os.ReadFile(filepath.Join(root, "counter")); err != nil || string(data) != "x" {
		t.Fatalf("counter: %q; %v", data, err)
	}
}

func TestJavaScriptUtilityPreservesExitStatusAndDiagnostics(t *testing.T) {
	for _, test := range []struct {
		name, source, diagnostic string
		code                     int
	}{
		{"success", `process.stdout.write("before"); process.exit(0); throw new Error("unreachable");`, "", 0},
		{"exit", `process.stdout.write("before"); process.stderr.write("selected exit"); process.exit(3);`, "selected exit", 3},
		{"error", `process.stdout.write("before"); throw new Error("helper failed");`, "helper failed", 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			command := javascriptUtilityCommand(t, t.TempDir(), test.source)
			var stdout, stderr bytes.Buffer
			command.Stdout, command.Stderr = &stdout, &stderr
			err := command.Run()
			if command.ProcessState == nil || command.ProcessState.ExitCode() != test.code || stdout.String() != "before" {
				t.Fatalf("status: %v; error: %v; stdout: %q; stderr: %q", command.ProcessState, err, stdout.String(), stderr.String())
			}
			if test.diagnostic == "" && stderr.Len() != 0 || test.diagnostic != "" && !strings.Contains(stderr.String(), test.diagnostic) {
				t.Fatalf("unexpected diagnostic: %q", stderr.String())
			}
		})
	}
}

func TestJavaScriptUtilityInterruptsBusyScript(t *testing.T) {
	command := javascriptUtilityCommand(t, t.TempDir(), `process.stdout.write("ready"); while (true) {}`)
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	ready := make([]byte, len("ready"))
	if _, err := io.ReadFull(stdout, ready); err != nil || string(ready) != "ready" {
		_ = command.Process.Kill()
		_ = command.Wait()
		t.Fatalf("script readiness: %q; %v", ready, err)
	}
	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := command.Wait(); err == nil || !strings.Contains(stderr.String(), "context canceled") {
		t.Fatalf("cancellation: %v; stderr: %q", err, stderr.String())
	}
}

func TestJavaScriptUtilityCancellationStopsTermIgnoringDescendants(t *testing.T) {
	for attempt := range 3 {
		t.Run(strconv.Itoa(attempt), func(t *testing.T) {
			root := t.TempDir()
			pidfile := filepath.Join(root, "child.pid")
			command := javascriptUtilityCommand(t, root, `import {spawnSync} from "node:child_process";
			const result=spawnSync("/bin/sh",["-c",'trap "" TERM; echo $$ > "$1"; while :; do sleep 0.02; done',"held",process.argv[2]],{encoding:"utf8"});
			if(result.error)throw result.error;`, pidfile)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var child int
			var identity string
			t.Cleanup(func() {
				if child > 0 && identity != "" {
					_, birth, _ := strings.Cut(identity, ":")
					_ = process.Cleanup(child, birth)
				}
			})
			done := make(chan process.Output, 1)
			go func() {
				controls := make(chan process.Control, 1)
				output, err := process.Run(ctx, process.Command{File: command.Path, Args: command.Args[1:], Cwd: root, OwnDescendantSessions: true}, controls, func(event process.Event) bool {
					if event.Type == "started" {
						controls <- process.Control{Type: "admit"}
					}
					return true
				})
				if err != nil {
					t.Error(err)
				}
				done <- output
			}()
			deadline := time.Now().Add(5 * time.Second)
			for child == 0 {
				data, _ := os.ReadFile(pidfile)
				child, _ = strconv.Atoi(strings.TrimSpace(string(data)))
				if child != 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("module did not start its controlled child")
				}
				time.Sleep(5 * time.Millisecond)
			}
			identity = storage.WriterIdentity(child)
			cancel()
			if result := <-done; !result.Cancelled {
				t.Fatal("outer helper did not observe cancellation", result)
			}
			// Observe asynchronous SIGKILL delivery within the process owner's
			// existing 250 ms cleanup grace; the controlled child waits indefinitely.
			deadline = time.Now().Add(250 * time.Millisecond)
			for !storage.WriterExited(identity) {
				if time.Now().After(deadline) {
					t.Fatal("cancelled module left its TERM-ignoring child alive", child)
				}
				time.Sleep(time.Millisecond)
			}
		})
	}
}
