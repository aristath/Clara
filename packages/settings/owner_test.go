package settings

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestApplicationOwnerRemembersMissingRecordsWithoutBlockingOtherProfiles(t *testing.T) {
	root := t.TempDir()
	device := filepath.Join(root, "settings.json")
	if err := os.WriteFile(device, []byte(`{"defaultModel":"configured"}`), 0600); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	q := j.New("op", "load-device", "devicePath", device)
	if reply := owner.Call(q); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	if err := os.Remove(device); err != nil {
		t.Fatal(err)
	}
	if reply := owner.Call(q); !strings.Contains(text(reply.Get("error")), "unavailable") {
		t.Fatal("known settings became defaults", string(j.Encode(reply)))
	}
	if reply := owner.Call(j.New("op", "load-user", "userPath", filepath.Join(root, "other/settings.json"), "workspace", root)); reply.Get("error") != nil {
		t.Fatal("unrelated profile blocked", reply.Get("error"))
	}
}

func TestOwnerSerializesPreparationThroughPublication(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	owner := &Owner{}
	first := j.New("op", "save-device", "callId", "first", "devicePath", path, "value", j.New("defaultModel", "first"))
	prepared := owner.Step(first)
	if prepared.Get("plan") == nil || prepared.Get("error") != nil {
		t.Fatal(string(j.Encode(prepared)))
	}
	if replay := owner.Step(first); string(j.Encode(replay.Get("plan"))) != string(j.Encode(prepared.Get("plan"))) {
		t.Fatal("lost preparation reply changed the retained save")
	}
	second := first.Copy()
	second.Set("callId", "second")
	second.Set("value", j.New("defaultModel", "second"))
	queued := make(chan *j.Object, 1)
	go func() { queued <- owner.Step(second) }()
	select {
	case <-queued:
		t.Fatal("later save prepared against unpublished settings")
	case <-time.After(20 * time.Millisecond):
	}
	publication := first.Copy()
	publication.Set("op", "publish")
	publication.Set("plan", prepared.Get("plan"))
	if reply := owner.Step(publication); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	select {
	case reply := <-queued:
		if reply.Get("error") != nil || reply.Get("plan") == nil {
			t.Fatal(string(j.Encode(reply)))
		}
		second.Set("op", "publish")
		second.Set("plan", reply.Get("plan"))
		if reply := owner.Step(second); reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
	case <-time.After(time.Second):
		t.Fatal("publication did not release the next save")
	}
	if reply := owner.Call(j.New("op", "load-device", "devicePath", path)); object(reply.Get("result")).Get("defaultModel") != "second" {
		t.Fatal(string(j.Encode(reply)))
	}
}

func TestOwnerRestoresPreparedSaveBeforeNewEditorWrites(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	old := &Owner{}
	input := j.New("op", "save-device", "callId", "pending", "devicePath", path, "value", j.New("defaultModel", "pending"))
	prepared := old.Step(input)
	publication := input.Copy()
	publication.Set("op", "publish")
	publication.Set("plan", prepared.Get("plan"))
	owner := &Owner{}
	owner.Observe(old.Checkpoint())
	if problem := owner.Retain(publication); problem != nil {
		t.Fatal(string(j.Encode(problem)))
	}
	done := make(chan *j.Object, 1)
	go func() {
		done <- owner.Call(j.New("op", "save-device", "devicePath", path, "value", j.New("defaultModel", "newer")))
	}()
	select {
	case <-done:
		t.Fatal("new editor save bypassed the restored reservation")
	case <-time.After(20 * time.Millisecond):
	}
	if reply := owner.Step(publication); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	select {
	case reply := <-done:
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
	case <-time.After(time.Second):
		t.Fatal("retained save did not release the editor")
	}
	if reply := owner.Call(j.New("op", "load-device", "devicePath", path)); object(reply.Get("result")).Get("defaultModel") != "newer" {
		t.Fatal(string(j.Encode(reply)))
	}
}

func TestOwnerRetainsDurabilityConfirmationAcrossReplacementAndRepair(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "shared")
	path := filepath.Join(directory, "settings.json")
	old := &Owner{}
	if reply := old.Call(j.New("op", "save-device", "devicePath", path, "value", j.New("defaultModel", "configured"))); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	moved := filepath.Join(root, "moved")
	if err := os.Rename(directory, moved); err != nil {
		t.Fatal(err)
	}
	old.queueConfirmation(j.New("op", "confirm", "kind", "device", "devicePath", path))
	checkpoint := old.Checkpoint()
	old.Close()
	if len(array(checkpoint.Get("confirmations"))) != 1 {
		t.Fatal("pending flush was not retained")
	}
	owner := &Owner{}
	defer owner.Close()
	owner.Observe(checkpoint)
	if reply := owner.Call(j.New("op", "load-device", "devicePath", path)); reply.Get("error") == nil {
		t.Fatal("unavailable saved settings became defaults")
	}
	if err := os.Rename(moved, directory); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(3 * time.Second)
	for len(array(owner.Checkpoint().Get("confirmations"))) != 0 {
		select {
		case <-deadline:
			t.Fatal("restored durability confirmation never completed")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if reply := owner.Call(j.New("op", "load-device", "devicePath", path)); object(reply.Get("result")).Get("defaultModel") != "configured" {
		t.Fatal(string(j.Encode(reply)))
	}
}

func TestApplicationOwnerSerializesWholeSavesAndPreservesUnknownFields(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"future":{"keep":true}}`), 0600); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	var group sync.WaitGroup
	for range 20 {
		group.Go(func() {
			reply := owner.Call(j.New("op", "save-device", "devicePath", path, "value", j.New("defaultModel", "selected")))
			if reply.Get("error") != nil {
				t.Error(reply.Get("error"))
			}
		})
	}
	group.Wait()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(raw)
	if err != nil || object(object(value).Get("future")).Get("keep") != true || object(value).Get("defaultModel") != "selected" {
		t.Fatalf("saved fields lost: %s %v", raw, err)
	}
}

func TestOwnerCheckpointChangesOnlyWhenStorageObservationsChange(t *testing.T) {
	root := t.TempDir()
	owner := &Owner{}
	request := j.New("op", "load-user", "userPath", filepath.Join(root, "user.json"), "workspace", root)
	owner.Call(request)
	before := string(j.Encode(owner.Checkpoint()))
	for range 10 {
		owner.Call(request)
	}
	if after := string(j.Encode(owner.Checkpoint())); after != before {
		t.Fatal("unchanged reads changed the observation checkpoint", before, after)
	}
	owner.Observe(owner.Checkpoint())
	if after := string(j.Encode(owner.Checkpoint())); after != before {
		t.Fatal("unchanged restoration changed the observation checkpoint", before, after)
	}
}

func TestOperatorEditWaitsForPreparedSaveAndMergesItsLatestRawRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	owner := &Owner{}
	defer owner.Close()
	input := j.New("op", "write-device", "callId", "editor", "devicePath", path, "value", j.New("defaultModel", "newer", "future", false))
	prepared := owner.Step(input)
	if prepared.Get("error") != nil {
		t.Fatal(string(j.Encode(prepared)))
	}
	started, done := make(chan struct{}), make(chan *j.Object, 1)
	go func() {
		close(started)
		done <- owner.UpdateDevice(path, func(value *j.Object) error { value.Set("mcpServers", []any{}); return nil })
	}()
	<-started
	select {
	case reply := <-done:
		t.Fatalf("operator bypassed prepared save: %s", j.Encode(reply))
	case <-time.After(20 * time.Millisecond):
	}
	input.Set("op", "publish")
	input.Set("plan", prepared.Get("plan"))
	if reply := owner.Step(input); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	select {
	case reply := <-done:
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
	case <-time.After(time.Second):
		t.Fatal("operator edit did not resume")
	}
	reply := owner.Call(j.New("op", "read-device", "devicePath", path))
	value := object(reply.Get("result"))
	if value.Get("defaultModel") != "newer" || value.Get("future") != false || string(j.Encode(value.Get("mcpServers"))) != "[]" {
		t.Fatal(string(j.Encode(reply)))
	}
}
