package conversations

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aristath/go-storage/jsonvalue"
)

func TestJobPolicyTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/job-policy-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(decoded)
	for index, item := range arr(fixture.Get("cases")) {
		c := obj(item)
		t.Run(fmt.Sprint(index), func(t *testing.T) {
			value, err := jobPolicy(c.Copy().Merge(New("facts", fixture.Get("facts"))))
			if err != nil || string(Encode(value)) != string(Encode(c.Get("value"))) {
				t.Fatalf("got %s error %v; predecessor %s", Encode(value), err, Encode(c.Get("value")))
			}
		})
	}
}

func jobTestAdmission(t *testing.T, root string) *Object {
	t.Helper()
	plan := obj(jobTestValue(t, root, "runtimePlan", New("active", New(), "polls", New(), "now", 1700000000000, "concurrency", 8), New()))
	ready := arr(plan.Get("ready"))
	if len(ready) != 1 {
		t.Fatalf("expected one queued action: %s", Encode(plan))
	}
	return obj(obj(ready[0]).Get("admission"))
}

func TestJobPreparedAdmissionSurvivesReplacementWithoutChangingConcurrentEdits(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	id := job.Get("id")
	intent := jobTestAdmission(t, root)
	// Round-trip the actual wire representation: object field order is immaterial.
	wire, err := Decode(Encode(intent))
	if err != nil {
		t.Fatal(err)
	}
	if jobTestValue(t, root, "schedule", job, New(), wire, true) != true {
		t.Fatal("claim rejected")
	}
	jobTestValue(t, root, "close")
	if jobTestValue(t, root, "schedule", job, New(), wire, true) != true {
		t.Fatal("lost reply was not reconciled")
	}
	if !jsonvalue.DeepEqual(jobTestValue(t, root, "files.get", id), intent.Get("after")) {
		t.Fatal("claim applied twice")
	}
	jobTestValue(t, root, "requestCancellation", id)
	if jobTestValue(t, root, "schedule", job, New(), wire, true) != false {
		t.Fatal("claim replaced a newer cancellation")
	}
	if !truth(obj(jobTestValue(t, root, "getMetadata", id)).Get("cancelRequested")) {
		t.Fatal("cancellation lost")
	}
	bad := obj(clone(intent))
	obj(bad.Get("after")).Set("resources", []any{"different"})
	reply, err := jobTestRequest(root, "schedule", job, New(), bad, true)
	if err != nil || reply.Get("error") != "Invalid prepared action admission" {
		t.Fatalf("invalid transition accepted: %s %v", Encode(reply), err)
	}
}

func TestJobPreparedAdmissionWaitsForResourceRecovery(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	intent := jobTestAdmission(t, root)
	if jobTestValue(t, root, "schedule", job, New(), intent, false) != false {
		t.Fatal("admitted before inventory recovery")
	}
	if jobTestValue(t, root, "schedule", job, New(), intent, true) != true {
		t.Fatal("claim rejected")
	}
	for _, args := range [][]any{{job, New(), intent, false}, {job, New("gpu", "other-owner"), intent, true}} {
		reply, err := jobTestRequest(root, "schedule", args...)
		if err != nil || !truth(reply.Get("storage")) {
			t.Fatalf("accepted claim was forgotten: %s %v", Encode(reply), err)
		}
	}
	if jobTestValue(t, root, "schedule", job, New(), intent, true) != true {
		t.Fatal("repaired inventory did not recover")
	}
}

func TestJobRuntimePlanPreservesBudgetOrderingAndHolds(t *testing.T) {
	job := func(id, name, status string) *Object {
		return New("id", id, "name", name, "status", status, "resources", []any{}, "external", []any{})
	}
	queued, cancelled := job("ordinary", "write_file", "queued"), job("cancel", "write_file", "queued")
	cancelled.Set("cancelRequested", true)
	video := job("video", "video_render", "pending").Merge(New("resources", []any{"gpu"}, "external", []any{New("kind", "video", "id", "accepted")}))
	jobs := []any{queued, job("paused", "memory_create", "queued"), cancelled, video, job("coordinator", "run_playbook", "queued")}
	input := New("jobs", jobs, "active", New("running", false, "parent", true), "concurrency", 2, "polls", New("video", 2000, "expired", 1000), "now", 1000)
	facts := New("legacyNames", []any{"memory_create"})
	plan := jobRuntimePlan(input, facts)
	ready := arr(plan.Get("ready"))
	if num(plan.Get("slots")) != 1 || len(ready) != 3 || num(obj(ready[0]).Get("index")) != 0 || !truth(obj(ready[1]).Get("cancel")) || !truth(obj(ready[2]).Get("coordinator")) {
		t.Fatalf("invalid queue plan: %s", Encode(plan))
	}
	if obj(plan.Get("reservations")).Get("gpu") != "video" || !jsonvalue.DeepEqual(plan.Get("expired"), []any{"expired"}) {
		t.Fatalf("hold/deadline lost: %s", Encode(plan))
	}
	queued.Set("resources", []any{"filesystem"})
	facts.Set("initializing", true)
	if len(arr(jobRuntimePlan(input, facts).Get("ready"))) != 2 {
		t.Fatal("initialization admitted resource work")
	}
}

func TestJobRuntimeErrorRetainsAcceptedWorkAndCancellationTruth(t *testing.T) {
	for _, c := range []struct {
		name, status, action string
		input                *Object
		facts                *Object
	}{
		{"video_render", "running", "keep", New("shutdown", true), New()},
		{"mcp__songya__save_memory", "running", "keep", New("shutdown", true), New("songyaWrites", []any{"mcp__songya__save_memory"})},
		{"write_file", "pending", "keep", New("aborted", true), New()},
		{"run_playbook", "running", "retry", New("storage", true, "now", 10), New()},
		{"write_file", "running", "finish", New("aborted", true, "outcomeUnknown", true), New()},
		{"video_render", "running", "finish", New("shutdown", true, "cancelRequested", true, "aborted", true), New()},
	} {
		input := c.input.Copy().Merge(New("jobs", []any{New("name", c.name, "status", c.status)}, "message", "original error"))
		plan := jobRuntimeError(input, c.facts)
		if plan.Get("action") != c.action {
			t.Fatalf("%s %s: %s", c.name, c.status, Encode(plan))
		}
		if c.action == "retry" && (num(plan.Get("retryAt")) != 3010 || !truth(plan.Get("requeue"))) {
			t.Fatal("retry identity/timing changed")
		}
		if truth(c.input.Get("outcomeUnknown")) && plan.Get("status") != "unknown" {
			t.Fatal("uncertain effect became cancelled")
		}
	}
}

func TestJobProfileDiscoveryFindsCurrentStoresAndRecoversDirectoryFailure(t *testing.T) {
	data, err := os.ReadFile("testdata/job-profile-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(decoded)
	root := t.TempDir()
	for _, directory := range arr(fixture.Get("directories")) {
		if err := os.MkdirAll(filepath.Join(root, str(directory)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(root, "configured"), filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	input := New("directory", root, "configured", fixture.Get("configured"))
	users, err := jobProfiles(input)
	if err != nil {
		t.Fatal(err)
	}
	if !jsonvalue.DeepEqual(fixture.Get("observed"), []any{"configured", "legacy"}) {
		t.Fatal("predecessor observation was rewritten")
	}
	for _, expected := range []string{"configured", "legacy", "empty", "orphan-chat", "orphan-standalone"} {
		if !slices.Contains(users, any(expected)) {
			t.Fatalf("current profile missing: %s", expected)
		}
	}
	if len(users) != 5 || users[0] != "configured" {
		t.Fatalf("aliases/duplicates/order: %v", users)
	}
	held := root + ".held"
	if err := os.Rename(root, held); err != nil {
		t.Fatal(err)
	}
	_, failed := jobProfiles(input)
	if err := os.Rename(held, root); err != nil {
		t.Fatal(err)
	}
	if failed == nil {
		t.Fatal("missing inventory became authoritative empty")
	}
	if recovered, err := jobProfiles(input); err != nil || !jsonvalue.DeepEqual(recovered, users) {
		t.Fatalf("directory repair failed: %v %v", recovered, err)
	}
}
