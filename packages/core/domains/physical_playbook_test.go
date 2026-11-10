package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func waitNativePhysicalReceipt(t *testing.T, provider *ExecutionProvider, id string) *j.Object {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		value, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "status", "id", id))
		if err != nil {
			t.Fatal(err)
		}
		reply := objectValue(value)
		if reply.Get("status") == "done" {
			return reply
		}
		if time.Now().After(deadline) {
			t.Fatal("native physical playbook did not settle", id, reply.Get("status"))
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func nativePhysicalPlaybookInput() *j.Object {
	input := physicalTestInput("playbook-run")
	objectValue(input.Get("job")).Set("id", "accepted-tool-job")
	objectValue(input.Get("effect")).Merge(j.New("playbookId", "native-queue", "inputs", j.New("literal", []any{true, nil, "α🐾"}), "reasoning_effort", "medium", "queue", true))
	return input
}

func TestNativePhysicalPlaybookKeepsAcceptedAdmissionAcrossCoreReplacement(t *testing.T) {
	h, provider, directory := nativeManualFixture(t, `const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/accepted","x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done; printf retained',"--",playbook.dir+"/child",playbook.dir+"/continue"],{encoding:"utf8"});await finish({ok:true,text:child.stdout});`)
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600) })
	var mu sync.Mutex
	current := h
	lost := make(chan struct{})
	resume := make(chan struct{})
	first := true
	provider.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		if action != "executionPlaybook" || user != "user-1" {
			return nil, errors.New("unexpected legacy/application callback")
		}
		mu.Lock()
		owner := current
		mu.Unlock()
		reply := owner.privateRequest(WithConsumer(ctx, storage.WriterIdentity(os.Getpid())), objectValue(input))
		if first && reply.Get("result") != nil {
			first = false
			close(lost)
			<-resume
			return nil, errors.New("controlled lost admission reply")
		}
		return reply, nil
	}
	request := j.New("command", "start", "id", "original-tool-waiter", "input", nativePhysicalPlaybookInput())
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", request); err != nil {
		t.Fatal(err)
	}
	select {
	case <-lost:
	case <-time.After(10 * time.Second):
		t.Fatal("native application did not accept the original tool")
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	mu.Lock()
	current = replacement
	mu.Unlock()
	close(resume)
	if reply := replacement.playbookQueueCall(t.Context(), j.New("command", "start")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	receipt := waitNativePhysicalReceipt(t, provider, "original-tool-waiter")
	value := objectValue(receipt.Get("value"))
	run := objectValue(value.Get("run"))
	if receipt.Has("failure") || run.Get("id") != "accepted-tool-job" || run.Get("triggeringUserId") != "user-1" || run.Get("reasoningEffort") != "medium" || run.Get("status") != "succeeded" || !strings.Contains(stringValue(objectValue(value.Get("output")).Get("output")), "retained") {
		t.Fatal("native tool changed its raw canonical outcome", string(j.Encode(receipt)))
	}
	for _, name := range []string{"accepted", "child"} {
		if data, err := os.ReadFile(filepath.Join(directory, name)); err != nil || string(data) != "x" {
			t.Fatal("lost admission or Core replacement repeated a physical effect", name, string(data), err)
		}
	}
	again, err := provider.Call(t.Context(), "jobProvider", "user-1", request)
	if err != nil || !j.DeepEqual(again, receipt) {
		t.Fatal("observation replaced the original result", err)
	}
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original-tool-waiter", "receipt", receipt.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
	stopNativeQueue(t, replacement, provider)
}

func TestNativePhysicalPlaybookDistinguishesUserCancellationFromShutdown(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel", true: "shutdown"}[shutdown], func(t *testing.T) {
			h, provider, directory := nativeManualFixture(t, `const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/accepted","x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done',"--",playbook.dir+"/child",playbook.dir+"/continue"],{encoding:"utf8"});await finish({ok:true,text:"Useful output"});`)
			t.Cleanup(func() { _ = os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600) })
			provider.effect = func(ctx context.Context, action, user string, input any) (any, error) {
				if action != "executionPlaybook" {
					return nil, errors.New("unexpected legacy/application callback")
				}
				return h.privateRequest(WithConsumer(ctx, storage.WriterIdentity(os.Getpid())), objectValue(input)), nil
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "selected-waiter", "input", nativePhysicalPlaybookInput())); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(10 * time.Second)
			for {
				if data, _ := os.ReadFile(filepath.Join(directory, "child")); string(data) == "x" {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("native tool did not reach physical acceptance")
				}
				time.Sleep(5 * time.Millisecond)
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "cancel", "id", "selected-waiter", "shutdown", shutdown)); err != nil {
				t.Fatal(err)
			}
			receipt := waitNativePhysicalReceipt(t, provider, "selected-waiter")
			problem := objectValue(receipt.Get("failure"))
			if problem.Get("code") != "ABORT_ERR" || problem.Get("message") != "The operation was aborted" || problem.Get("outcomeUnknown") != false {
				t.Fatal("predecessor wait cancellation changed", string(j.Encode(receipt)))
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "selected-waiter", "receipt", receipt.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
			if shutdown {
				value, err := provider.runtime.Read("getWorkItem", "accepted-tool-job")
				if err != nil || objectValue(value).Get("status") != "running" {
					t.Fatal("shutdown cancelled useful canonical work", err, string(j.Encode(value)))
				}
				if err := os.WriteFile(filepath.Join(directory, "continue"), []byte("continue"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			want := map[bool]string{false: "cancelled", true: "done"}[shutdown]
			if item := waitManualWork(t, provider, "accepted-tool-job"); item.Get("status") != want {
				t.Fatal("cancellation scope changed", string(j.Encode(item)))
			}
			stopNativeQueue(t, h, provider)
		})
	}
}
