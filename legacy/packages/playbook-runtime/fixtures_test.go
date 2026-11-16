package playbooks

import (
	"testing"
)

func mutation(op string) bool {
	return includes(op, "enqueueWorkItem", "claimNextWorkItem", "markWorkItemRunning", "finishWorkItem", "createPlaybookRun", "updatePlaybookRun", "upsertPlaybookRunStep", "appendPlaybookRunEvent", "recoverInterruptedWorkItems")
}
func testFiles(t *testing.T, root string) *Files {
	t.Helper()
	f := newFiles(root, func() {})
	t.Cleanup(func() { _ = f.close() })
	return f
}
func invoke(f *Files, op string, args []any) (any, error) {
	fn := func() (any, error) { return f.call(op, args, 0) }
	if mutation(op) {
		return f.atomic(uuid(), fn)
	}
	return fn()
}
