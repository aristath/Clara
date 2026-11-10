package playbooks

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Preserve the original runtime-files/retention.test.ts assertions against the
// canonical owner before retiring its independently initialized Node facade.
func TestRetentionProtectsActiveWorkAndPrunesExpiredRecords(t *testing.T) {
	const day = float64(86400000)
	const now, old, recent = 10 * day, 9*day - 1, 9*day + 1
	for _, scenario := range []string{"terminal", "active", "nested", "protected", "damaged", "boundary", "symlink"} {
		t.Run(scenario, func(t *testing.T) {
			f := testFiles(t, t.TempDir())
			input := func(id string) *Object {
				return j.New("id", id, "playbookId", "test", "scheduleId", "manual", "runAsUserId", "user-1")
			}
			completed := func(id string, at float64, status string) {
				t.Helper()
				mustCall(t, f, "enqueueWorkItem", input(id), at-2)
				mustCall(t, f, "createPlaybookRun", input(id).Merge(j.New("workItemId", id, "mode", "manual")), at-2)
				mustCall(t, f, "appendPlaybookRunEvent", id, "node:complete", j.New("output", "saved output"), "step", at-1)
				mustCall(t, f, "upsertPlaybookRunStep", j.New("runId", id, "stepId", "step", "stepType", "tool", "status", "succeeded"), at-1)
				mustCall(t, f, "updatePlaybookRun", id, j.New("status", status, "completedAt", at), at)
				mustCall(t, f, "finishWorkItem", id, completionStatus(status), nil, at)
			}
			prune := func(at float64, want float64, protected ...any) {
				t.Helper()
				got, err := f.prune(protected, at)
				if err != nil || string(j.Encode(got)) != string(j.Encode(want)) {
					t.Fatal("predecessor retention count changed", got, want, err)
				}
			}
			switch scenario {
			case "terminal":
				for _, status := range []string{"succeeded", "failed", "cancelled", "interrupted"} {
					completed(status, old, status)
				}
				completed("recent", recent, "succeeded")
				state, err := os.ReadFile(filepath.Join(f.Root, "state.json"))
				if err != nil {
					t.Fatal(err)
				}
				before, err := os.ReadDir(filepath.Join(f.Root, "pending"))
				if err != nil {
					t.Fatal(err)
				}
				prune(now, 8)
				for _, id := range []string{"succeeded", "failed", "cancelled", "interrupted"} {
					for _, path := range []string{queuePath(id), runPath(id)} {
						if _, err := os.Stat(filepath.Join(f.Root, path)); !os.IsNotExist(err) {
							t.Fatal("expired record survived", path, err)
						}
					}
					if mustCall(t, f, "getPlaybookRun", id) != nil || mustCall(t, f, "getWorkItem", id) != nil {
						t.Fatal("expired identity survived", id)
					}
				}
				for _, method := range []string{"listWorkItems", "listPlaybookRuns"} {
					rows := array(mustCall(t, f, method))
					if len(rows) != 1 || object(rows[0]).Get("id") != "recent" {
						t.Fatal("recent history changed", method, rows)
					}
				}
				after, err := os.ReadFile(filepath.Join(f.Root, "state.json"))
				if err != nil || !bytes.Equal(after, state) {
					t.Fatal("retention changed allocation state", err)
				}
				pending, err := os.ReadDir(filepath.Join(f.Root, "pending"))
				if err != nil || len(pending) != len(before) {
					t.Fatal("retention left a pending deletion", err)
				}
				expired, err := os.ReadDir(filepath.Join(f.Root, "expired"))
				if err != nil || len(expired) != 0 {
					t.Fatal("retention left expired copies", err)
				}
				if err := f.close(); err != nil {
					t.Fatal(err)
				}
				f = testFiles(t, f.Root)
				if mustCall(t, f, "getPlaybookRun", "succeeded") != nil || object(mustCall(t, f, "getPlaybookRunOutput", "recent")).Get("output") != "saved output" {
					t.Fatal("reopen lost retained history")
				}
				prune(now, 0)
			case "active":
				completed("late", recent, "succeeded")
				mustCall(t, f, "enqueueWorkItem", input("queued"), old)
				mustCall(t, f, "createPlaybookRun", input("waiting").Merge(j.New("mode", "manual", "status", "waiting")), old)
				completed("updated", old, "succeeded")
				mustCall(t, f, "updatePlaybookRun", "updated", j.New("title", "readjusted"), recent)
				prune(now, 0)
				if object(mustCall(t, f, "getPlaybookRun", "waiting")).Get("status") != "waiting" || object(mustCall(t, f, "getWorkItem", "queued")).Get("status") != "queued" {
					t.Fatal("active work was lost")
				}
			case "nested":
				completed("child", old, "succeeded")
				mustCall(t, f, "createPlaybookRun", input("parent").Merge(j.New("mode", "manual", "status", "waiting")), old)
				mustCall(t, f, "appendPlaybookRunEvent", "parent", "child_run", j.New("runId", "child"), nil, old)
				prune(now, 0)
				if object(mustCall(t, f, "getPlaybookRunOutput", "child")).Get("output") != "saved output" {
					t.Fatal("nested useful output was lost")
				}
				mustCall(t, f, "updatePlaybookRun", "parent", j.New("status", "succeeded", "completedAt", recent), recent)
				prune(now, 0)
				prune(now+day, 3)
			case "protected":
				completed("linked", old, "succeeded")
				mustCall(t, f, "updatePlaybookRun", "linked", j.New("status", "waiting"), old)
				completed("tool-owned", old, "succeeded")
				prune(now, 0, "tool-owned")
				if mustCall(t, f, "getWorkItem", "linked") == nil || mustCall(t, f, "getPlaybookRun", "tool-owned") == nil {
					t.Fatal("protected linked work was lost")
				}
				prune(now, 2)
			case "damaged":
				completed("done", old, "succeeded")
				if err := f.close(); err != nil {
					t.Fatal(err)
				}
				f = testFiles(t, f.Root)
				if err := os.WriteFile(filepath.Join(f.Root, runPath("done"), "meta.json"), []byte("broken"), 0600); err != nil {
					t.Fatal(err)
				}
				if _, err := f.prune(nil, now); err == nil {
					t.Fatal("damaged identity permitted deletion")
				}
				if _, err := os.Stat(filepath.Join(f.Root, queuePath("done"))); err != nil {
					t.Fatal("damaged linked queue was deleted", err)
				}
			case "boundary":
				completed("boundary", now-day, "succeeded")
				completed("legacy", old, "succeeded")
				mustCall(t, f, "updatePlaybookRun", "legacy", j.New("completedAt", nil), old)
				completed("young", recent, "succeeded")
				prune(now, 4)
				if mustCall(t, f, "getPlaybookRun", "boundary") != nil || mustCall(t, f, "getPlaybookRun", "legacy") != nil || mustCall(t, f, "getPlaybookRun", "young") == nil {
					t.Fatal("24-hour boundary changed")
				}
			case "symlink":
				completed("done", old, "succeeded")
				outside := t.TempDir()
				if err := os.WriteFile(filepath.Join(outside, "keep"), []byte("keep"), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, filepath.Join(f.Root, "expired")); err != nil {
					t.Fatal(err)
				}
				if _, err := f.prune(nil, now); err == nil {
					t.Fatal("expiration symlink was accepted")
				}
				if data, err := os.ReadFile(filepath.Join(outside, "keep")); err != nil || string(data) != "keep" {
					t.Fatal("external data was changed", err)
				}
				if mustCall(t, f, "getPlaybookRun", "done") == nil {
					t.Fatal("unsafe expiration deleted useful history")
				}
			}
		})
	}
}
