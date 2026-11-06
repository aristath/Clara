package automations

import "testing"

func TestRuleStageRetainsAnUnpublishedMutationWithoutAnOpenTransaction(t *testing.T) {
	e := NewEngine()
	t.Cleanup(func() { _ = e.Close() })
	root := t.TempDir()
	input := newObject("id", testRuleID, "name", "Stage once", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "record"), "authority", "observation")
	q := newObject("directory", root, "op", "ruleStage", "now", 1000, "request", newObject("op", "ruleCreate", "input", input))
	staged := obj(request(t, e, root, "ruleStage", "now", 1000, "request", q.Get("request")))
	if obj(staged.Get("value")).Get("id") != testRuleID || staged.Get("prepared") == nil {
		t.Fatal("Missing prepared result", staged)
	}
	if rows := arr(request(t, e, root, "ruleList")); len(rows) != 0 {
		t.Fatal("Unpublished result leaked", rows)
	}
	if _, err := e.Run(q); err == nil {
		t.Fatal("Admitted another mutation before retaining publication")
	}
	if _, err := e.readCommitted(newObject("directory", root, "op", "ruleList")); err == nil {
		t.Fatal("Native admissions ignored the prepared transaction")
	}
	request(t, e, root, "filesCommitPrepared", "prepared", staged.Get("prepared"))
	request(t, e, root, "ruleUpdate", "id", testRuleID, "expectedRevision", 1, "patch", newObject("name", "A newer edit"), "now", 2000)
	request(t, e, root, "filesCommitPrepared", "prepared", staged.Get("prepared"))
	row := obj(request(t, e, root, "ruleGet", "id", testRuleID))
	if row.Get("name") != "A newer edit" || row.Get("revision") != float64(2) {
		t.Fatal("Retried publication replaced newer work", row)
	}
	// Failed staging and unsupported operations leave no open transaction.
	for _, operation := range []string{"rulePut", "ruleCreate"} {
		fields := newObject("op", operation, "input", newObject("name", "Invalid"))
		if _, err := e.Run(newObject("directory", root, "op", "ruleStage", "request", fields)); err == nil {
			t.Fatal("Invalid stage succeeded", operation)
		}
		if started := request(t, e, root, "filesBegin"); started != true {
			t.Fatal("Failed stage stranded its transaction", operation)
		}
		request(t, e, root, "filesAbort")
	}
}
