package automations

import (
	"strings"
	"testing"
)

func TestMetadataSnapshotsStayDetachedAcrossIndexUpdates(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	for _, active := range []bool{false, true} {
		rows := arr(request(t, e, root, "filesMetadata", "kind", "rules", "active", active))
		meta := obj(rows[0])
		meta.Set("name", "Changed by caller")
		arr(meta.Get("_bodyKeys"))[0] = "changed by caller"
		for _, other := range []bool{false, true} {
			stored := obj(arr(request(t, e, root, "filesMetadata", "kind", "rules", "active", other))[0])
			if stored.Get("name") != "Observe" || arr(stored.Get("_bodyKeys"))[0] != "trigger" {
				t.Fatal("caller changed cached metadata")
			}
		}
	}
	request(t, e, root, "ruleArchive", "id", testRuleID, "expectedRevision", 1, "now", 2000)
	if len(arr(request(t, e, root, "filesMetadata", "kind", "rules", "active", true))) != 0 {
		t.Fatal("archived rule stayed active")
	}
	request(t, e, root, "ruleRestore", "id", testRuleID, "expectedRevision", 2, "now", 3000)
	meta := obj(arr(request(t, e, root, "filesMetadata", "kind", "rules", "active", true))[0])
	if meta.Get("name") != "Observe" || meta.Get("revision") != float64(3) {
		t.Fatal("restored rule did not replace the cached snapshot")
	}
}

func TestMetadataOverlaysPreserveOrderAndAbortIsolation(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	const second = "22222222-2222-4222-8222-222222222222"
	const third = "33333333-3333-4333-8333-333333333333"
	create := func(id string, enabled bool) {
		request(t, e, root, "ruleCreate", "input", newObject("id", id, "name", "Observe", "enabled", enabled, "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "record"), "authority", "observation"), "now", 1000)
	}
	check := func(active bool, expected ...string) {
		t.Helper()
		ids := []string{}
		for _, value := range arr(request(t, e, root, "filesMetadata", "kind", "rules", "active", active)) {
			ids = append(ids, text(obj(value).Get("id")))
		}
		if strings.Join(ids, ",") != strings.Join(expected, ",") {
			t.Fatalf("active=%t: got %v, want %v", active, ids, expected)
		}
	}
	create(second, false)
	for _, commit := range []bool{false, true} {
		request(t, e, root, "filesBegin")
		check(false, testRuleID, second)
		check(true, testRuleID)
		request(t, e, root, "ruleArchive", "id", testRuleID, "expectedRevision", 1, "now", 2000)
		request(t, e, root, "ruleUpdate", "id", second, "patch", newObject("enabled", true), "expectedRevision", 1, "now", 2000)
		create(third, true)
		check(false, testRuleID, second, third)
		check(true, second, third)
		if commit {
			prepared := request(t, e, root, "filesPrepare")
			request(t, e, root, "filesCommitPrepared", "prepared", prepared)
			check(false, testRuleID, second, third)
			check(true, second, third)
		} else {
			request(t, e, root, "filesAbort")
			check(false, testRuleID, second)
			check(true, testRuleID)
		}
	}
	request(t, e, root, "filesRemove", "kind", "rules", "id", second)
	check(false, testRuleID, third)
	check(true, third)
}
