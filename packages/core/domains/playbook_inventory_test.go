package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeRuntimeInventoryWaitsForAnAuthoritativeInitialObservation(t *testing.T) {
	root := t.TempDir()
	provider := NewExecutionProvider(root, nil)
	defer provider.Close(t.Context())
	unavailable := true
	h := New(root, contextApp(t), "user-1", func(ctx context.Context, action, user string, input any) (any, error) {
		if unavailable && action == "domainObservations" {
			return nil, nil // A missing response is not an empty fresh installation.
		}
		return provider.Call(ctx, action, user, input)
	})
	defer h.Close()
	provider.RetainRuntimeInventory(func(changes *j.Object) (*j.Object, error) {
		reply := h.playbookInventoryCall(t.Context(), j.New("executionHost", provider.id, "changes", changes))
		if reply.Has("error") {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		return objectValue(reply.Get("result")), nil
	})
	if _, err := provider.runtime.Read("listWorkItems"); err == nil {
		t.Fatal("unavailable guard source became an empty authoritative runtime")
	}
	if _, err := os.Stat(filepath.Join(root, "playbook-runtime")); !os.IsNotExist(err) {
		t.Fatal("writer initialized before its original guards were available", err)
	}
	unavailable = false
	if work, err := provider.runtime.Read("listWorkItems"); err != nil || len(values(work)) != 0 {
		t.Fatal("original writer did not recover after authoritative fresh observation", err)
	}
}

func TestNativeRuntimeInventoryRetainsLostAcknowledgementAndKnownMissingRecords(t *testing.T) {
	root := t.TempDir()
	current := NewExecutionProvider(root, nil)
	loseReply := false
	var lost, repeated *j.Object
	h := New(root, contextApp(t), "user-1", func(ctx context.Context, action, user string, input any) (any, error) {
		value, err := current.Call(ctx, action, user, input)
		if action == "domainObservations" && objectValue(input).Has("playbookRuntimeInventory") {
			snapshot := objectValue(objectValue(input).Get("playbookRuntimeInventory"))
			if loseReply {
				loseReply = false
				lost = objectValue(j.Clone(snapshot))
				return nil, errors.New("controlled lost inventory acknowledgement after acceptance")
			}
			if lost != nil && repeated == nil {
				repeated = objectValue(j.Clone(snapshot))
			}
		}
		return value, err
	})
	defer h.Close()
	defer func() {
		if err := current.Close(t.Context()); err != nil {
			t.Error(err)
		}
	}()
	bind := func(provider *ExecutionProvider) {
		provider.RetainRuntimeInventory(func(changes *j.Object) (*j.Object, error) {
			request := j.New("executionHost", provider.id)
			if changes != nil {
				request.Set("changes", changes)
			}
			reply := h.playbookInventoryCall(t.Context(), request)
			if reply.Has("error") {
				return nil, errors.New(stringValue(reply.Get("error")))
			}
			return objectValue(reply.Get("result")), nil
		})
	}
	bind(current)
	if _, err := current.runtime.Read("listWorkItems"); err != nil {
		t.Fatal(err)
	}
	publication, err := current.runtime.Prepare(
		playbookRecord("enqueueWorkItem", j.New("id", "accepted", "playbookId", "original", "scheduleId", "manual", "runAsUserId", "user-1")),
		playbookRecord("createPlaybookRun", j.New("id", "healthy", "playbookId", "another", "mode", "manual", "runAsUserId", "user-1")),
	)
	if err != nil {
		t.Fatal(err)
	}
	original := j.Clone(publication.Value)
	loseReply = true
	if err := current.runtime.Commit(publication); err == nil {
		t.Fatal("lost inventory acknowledgement falsely reported completed publication")
	}
	state := filepath.Join(root, "playbook-runtime", "state.json")
	before, err := os.ReadFile(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := current.runtime.Commit(publication); err != nil {
		t.Fatal("same accepted publication did not recover", err)
	}
	after, err := os.ReadFile(state)
	if err != nil || string(before) != string(after) || !j.DeepEqual(original, publication.Value) || lost == nil || !j.DeepEqual(lost, repeated) {
		t.Fatal("inventory repair repeated allocation, changed the original result or lost its delta", err)
	}
	var record string
	for _, value := range values(h.playbookInventory.Get("metadata")) {
		if strings.HasPrefix(stringValue(value), "queue/") {
			record = filepath.Join(root, "playbook-runtime", filepath.Dir(stringValue(value)))
		}
	}
	if record == "" {
		t.Fatal("accepted metadata was never positively observed")
	}
	previous := current
	if err := previous.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	current = NewExecutionProvider(root, nil)
	bind(current)
	if reply := h.playbookInventoryCall(t.Context(), j.New("executionHost", previous.id)); !reply.Has("error") {
		t.Fatal("retired physical lifetime could replace the current inventory")
	}
	held := filepath.Join(t.TempDir(), "held-record")
	if err := os.Rename(record, held); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := os.Stat(held); err == nil {
			_ = os.Rename(held, record)
		}
	}()
	if value, err := current.runtime.Read("getPlaybookRun", "healthy"); err != nil || objectValue(value).Get("id") != "healthy" {
		t.Fatal("missing unrelated work blocked a healthy record", err)
	}
	if _, err := current.runtime.Read("getWorkItem", "accepted"); err == nil {
		t.Fatal("known missing accepted work became an absent optional record")
	}
	if _, err := current.runtime.Prepare(playbookRecord("enqueueWorkItem", j.New("id", "duplicate", "playbookId", "original", "scheduleId", "manual", "runAsUserId", "user-1"))); err == nil {
		t.Fatal("missing known metadata permitted another admission")
	}
	if err := os.Rename(held, record); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		value, err := current.runtime.Read("getWorkItem", "accepted")
		if err == nil && objectValue(value).Get("id") == "accepted" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("original writer did not recover the restored record", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	work, err := current.runtime.Read("listWorkItems")
	if err != nil || len(values(work)) != 1 || objectValue(values(work)[0]).Get("id") != "accepted" {
		t.Fatal("record repair discarded or duplicated its accepted identity", err)
	}
}
