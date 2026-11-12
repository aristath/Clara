package conversations

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestDormantContinuationSurvivesExecutionDrainInventoryAndOwnerReplacement(t *testing.T) {
	root := jobTestRoot(t)
	original := &Owner{}
	job := obj(ownerJob(t, original, root, "create", jobTestInput()).Get("value"))
	ownerJob(t, original, root, "finish", job.Get("id"), "failed", New("ok", false, "text", "Original failure awaiting its conversation"))
	ownerJob(t, original, root, "markDelivered", job.Get("id"))
	rows := arr(ownerJob(t, original, root, "files.list", []any{"pending"}).Get("value"))
	if len(rows) != 1 || obj(rows[0]).Get("name") != completionNotice {
		t.Fatal("Real tool retirement did not retain its continuation", rows)
	}
	notice := str(obj(rows[0]).Get("id"))
	path, err := Path(filepath.Join(filepath.Dir(root), "chats"), "chat")
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if active, err := original.HasPendingExecution(); err != nil || active {
		t.Fatal("Dormant continuation blocked drain", active, err)
	}
	if retained, err := original.PendingJobHistory(nil); err != nil || !containsAny(retained, notice) {
		t.Fatal("Drain filtering lost retention protection", retained, err)
	}
	checkpoint := original.Checkpoint()
	ownerJob(t, original, root, "close")
	replacement := &Owner{}
	replacement.Observe(checkpoint)
	if active, err := replacement.HasPendingExecution(); err != nil || active {
		t.Fatal("Replacement invented execution for a saved notice", active, err)
	}
	if retained, err := replacement.PendingJobHistory(nil); err != nil || !containsAny(retained, notice) {
		t.Fatal("Replacement lost pending delivery", retained, err)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("Drain or replacement changed the pending conversation", err)
	}
	ownerJob(t, replacement, root, "create", jobTestInput().Copy().Merge(New("callId", "new-real-work")))
	if active, err := replacement.HasPendingExecution(); err != nil || !active {
		t.Fatal("Queued execution no longer blocked drain", active, err)
	}
	chats := filepath.Dir(path)
	if err := os.Rename(chats, chats+"-held"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(chats+"-held", chats)
	if _, err := replacement.HasPendingExecution(); err == nil {
		t.Fatal("An unavailable known inventory became idle")
	}
}

func ownerJob(t *testing.T, owner *Owner, root, method string, args ...any) *Object {
	t.Helper()
	request := New("op", "job", "root", root, "method", method, "args", args, "now", float64(10000))
	if method == "create" {
		// This fixture starts a new application lifetime with no accepted work.
		request.Set("retained", []any{})
	}
	reply := owner.Call(request, nil)
	if reply.Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	value := obj(reply.Get("value"))
	if value.Get("restore") == true {
		t.Fatal("request still requires original job observations")
	}
	return value
}

func TestOwnerJobInventoryReadsDoNotEraseDelayedReturnedOutcomes(t *testing.T) {
	root := jobTestRoot(t)
	original := &Owner{}
	job := obj(ownerJob(t, original, root, "create", jobTestInput()).Get("value"))
	id := str(job.Get("id"))
	original.retainJobOutcome(root, id, New("job", job, "raw", New("ok", true, "text", "Accepted output"), "failure", nil))
	accepted := original.Checkpoint()
	replacement := &Owner{}
	// Another profile's observations can advance the overall clock before this
	// returned effect reaches the newly opened native inventory.
	replacement.Observe(accepted.Without("jobs").Merge(New("version", float64(1000000))))
	ownerJob(t, replacement, root, "getMetadata", id)
	replacement.Observe(accepted)
	if outcome := replacement.jobOutcome(root, id); obj(outcome.Get("raw")).Get("text") != "Accepted output" {
		t.Fatal("an inventory read superseded a delayed returned effect", string(Encode(replacement.Checkpoint())))
	}
	replacement.retainJobOutcome(root, id, nil)
	cleared := replacement.Checkpoint()
	ownerJob(t, replacement, root, "getMetadata", id)
	replacement.Observe(accepted)
	if outcome := replacement.jobOutcome(root, id); outcome != nil {
		t.Fatal("stale observation resurrected a consumed outcome", string(Encode(outcome)))
	}
	other := &Owner{}
	other.Observe(cleared)
	other.Observe(accepted)
	if outcome := other.jobOutcome(root, id); outcome != nil {
		t.Fatal("cleared outcome clock did not survive replacement", string(Encode(outcome)))
	}
}

func TestOwnerJobWithoutObservationsRequiresRestore(t *testing.T) {
	root := jobTestRoot(t)
	owner := &Owner{}
	reply := owner.Call(New("op", "job", "root", root, "method", "files.ensure"), nil)
	if obj(reply.Get("value")).Get("restore") != true || obj(owner.Checkpoint().Get("jobs")) != nil {
		t.Fatal("missing observations became an authoritative empty inventory", string(Encode(reply)))
	}
}

func TestOwnerNativeJobCallReturnsNullForAnAbsentRecord(t *testing.T) {
	owner := &Owner{}
	reply := owner.JobCall(New("root", jobTestRoot(t), "method", "getMetadata", "args", []any{"never-accepted"}))
	if reply.Has("error") || !reply.Has("value") || reply.Get("value") != nil {
		t.Fatal("absent native record did not retain its null meaning", string(Encode(reply)))
	}
}

func TestOwnerPendingJobHistoryIncludesEveryObservedProfileAndRefusesUnavailableWork(t *testing.T) {
	owner := &Owner{}
	if pending, err := owner.PendingJobHistory(nil); err != nil || len(pending) != 0 {
		t.Fatal("fresh owner invented pending work", pending, err)
	}
	roots := []string{jobTestRoot(t), jobTestRoot(t)}
	ids := []any{}
	for _, root := range roots {
		job := obj(ownerJob(t, owner, root, "create", jobTestInput()).Get("value"))
		ids = append(ids, job.Get("id"))
	}
	pending, err := owner.PendingJobHistory(nil)
	if err != nil || !containsAny(pending, ids[0]) || !containsAny(pending, ids[1]) {
		t.Fatal("one profile hid another profile's accepted work", pending, ids, err)
	}
	source := filepath.Join(filepath.Dir(roots[0]), "chats")
	if err := os.Rename(source, source+"-held"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(source+"-held", source)
	if _, err := owner.PendingJobHistory(nil); err == nil {
		t.Fatal("unavailable known profile became settled work")
	}
	if got := obj(ownerJob(t, owner, roots[1], "getMetadata", ids[1]).Get("value")); got.Get("id") != ids[1] {
		t.Fatal("one unavailable profile prevented reading healthy work")
	}
	if err := os.Rename(source+"-held", source); err != nil {
		t.Fatal(err)
	}
	if pending, err := owner.PendingJobHistory(nil); err != nil || !containsAny(pending, ids[0]) || !containsAny(pending, ids[1]) {
		t.Fatal("repaired owner lost accepted work", pending, err)
	}
}

func TestOwnerNativeJobCallReusesRestoredGuardsWithoutAnExecutionHost(t *testing.T) {
	root := jobTestRoot(t)
	owner := &Owner{}
	created := owner.JobCall(New("root", root, "method", "create", "args", []any{jobTestInput()}, "now", float64(10000)))
	if created.Has("error") || created.Get("restore") == true || created.Get("completed") == nil {
		t.Fatal("native caller could not initialize its own inventory", string(Encode(created)))
	}
	id := obj(created.Get("value")).Get("id")
	checkpoint := owner.Checkpoint()
	if _, err := Run(New("op", "job", "root", root, "method", "close")); err != nil {
		t.Fatal(err)
	}
	chats := filepath.Join(filepath.Dir(root), "chats")
	if err := os.Rename(chats, chats+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	replacement := &Owner{}
	replacement.Observe(checkpoint)
	read := New("root", root, "method", "getMetadata", "args", []any{id})
	failed := replacement.JobCall(read)
	if failed.Get("error") == nil || failed.Get("storage") != true {
		t.Fatal("native recovery discarded known unavailable work", string(Encode(failed)))
	}
	if _, err := os.Stat(chats); !os.IsNotExist(err) {
		t.Fatal("native recovery recreated the unavailable source", err)
	}
	if err := os.Rename(chats+"-held", chats); err != nil {
		t.Fatal(err)
	}
	value := replacement.JobCall(read)
	if value.Has("error") || obj(value.Get("value")).Get("id") != id {
		t.Fatal("restoring the source did not recover the same accepted job", string(Encode(value)))
	}
}

func TestOwnerJobCheckpointRestoresUnavailableAcceptedWork(t *testing.T) {
	root := jobTestRoot(t)
	owner := &Owner{}
	created := ownerJob(t, owner, root, "create", jobTestInput())
	if created.Has("error") {
		t.Fatal(string(Encode(created)))
	}
	id := obj(created.Get("value")).Get("id")
	checkpoint := owner.Checkpoint()
	state := obj(obj(checkpoint.Get("jobs")).Get(root))
	if len(arr(state.Get("retained"))) != 1 || num(state.Get("allocation")) == 0 {
		t.Fatal("native checkpoint omitted the accepted action", string(Encode(checkpoint)))
	}
	// Drop the native engine as a Core process replacement would. No TS job
	// guard or allocation is supplied to the replacement owner.
	if _, err := Run(New("op", "job", "root", root, "method", "close")); err != nil {
		t.Fatal(err)
	}
	chats := filepath.Join(filepath.Dir(root), "chats")
	if err := os.Rename(chats, chats+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	replacement := &Owner{}
	replacement.Observe(checkpoint)
	failed := ownerJob(t, replacement, root, "getMetadata", id)
	if failed.Get("storage") != true {
		t.Fatal("unavailable accepted work became empty", string(Encode(failed)))
	}
	if _, err := os.Stat(chats); !os.IsNotExist(err) {
		t.Fatal("observation recreated unavailable storage", err)
	}
	if num(replacement.Checkpoint().Get("version")) < num(checkpoint.Get("version")) {
		t.Fatal("job-only checkpoint version regressed")
	}
	if err := os.Rename(chats+"-held", chats); err != nil {
		t.Fatal(err)
	}
	recovered := ownerJob(t, replacement, root, "getMetadata", id)
	if recovered.Has("error") || obj(recovered.Get("value")).Get("id") != id {
		t.Fatal("accepted work did not recover after source repair", string(Encode(recovered)))
	}
}

func TestOwnerJobCheckpointTracksCompletionAndIgnoresStaleObservations(t *testing.T) {
	root := jobTestRoot(t)
	owner := &Owner{}
	created := ownerJob(t, owner, root, "create", jobTestInput())
	id := obj(created.Get("value")).Get("id")
	before := owner.Checkpoint()
	completed := ownerJob(t, owner, root, "complete", id, New("ok", true, "text", "Accepted once"))
	if completed.Has("error") {
		t.Fatal(string(Encode(completed)))
	}
	after := owner.Checkpoint()
	if len(arr(obj(obj(after.Get("jobs")).Get(root)).Get("retained"))) != 0 {
		t.Fatal("completed work retained a live guard")
	}
	if num(after.Get("version")) <= num(before.Get("version")) {
		t.Fatal("job completion did not advance the checkpoint version")
	}
	owner.Observe(before)
	for i := 0; i < 3; i++ {
		read := ownerJob(t, owner, root, "getMetadata", id)
		if read.Has("error") || obj(read.Get("value")).Get("status") != "succeeded" {
			t.Fatal("stale observation changed completed work", string(Encode(read)))
		}
		if num(owner.Checkpoint().Get("version")) != num(after.Get("version")) {
			t.Fatal("unchanged job read changed the checkpoint version")
		}
	}
}

func TestOwnerJobCloseCannotRestoreAStaleGuard(t *testing.T) {
	root := jobTestRoot(t)
	owner := &Owner{}
	ownerJob(t, owner, root, "create", jobTestInput())
	before := owner.Checkpoint()
	ownerJob(t, owner, "", "close")
	owner.Observe(before)
	if len(arr(obj(obj(owner.Checkpoint().Get("jobs")).Get(root)).Get("retained"))) != 0 {
		t.Fatal("stale checkpoint restored closed job guards")
	}
}

func TestOwnerJobLateProfileObservationIsNotLostAfterAnotherProfileRead(t *testing.T) {
	firstRoot, secondRoot := jobTestRoot(t), jobTestRoot(t)
	owner := &Owner{}
	ownerJob(t, owner, firstRoot, "create", jobTestInput())
	earlier := owner.Checkpoint()
	accepted := ownerJob(t, owner, secondRoot, "create", jobTestInput())
	id := obj(accepted.Get("value")).Get("id")
	later := owner.Checkpoint()
	if _, err := Run(New("op", "job", "method", "close")); err != nil {
		t.Fatal(err)
	}
	replacement := &Owner{}
	replacement.Observe(earlier)
	// A delayed request from one profile may arrive before another profile's
	// newer checkpoint. The latter still carries accepted work to restore.
	ownerJob(t, replacement, firstRoot, "files.ensure")
	replacement.Observe(later)
	chats := filepath.Join(filepath.Dir(secondRoot), "chats")
	if err := os.Rename(chats, chats+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	response := replacement.Call(New("op", "job", "root", secondRoot, "method", "getMetadata", "args", []any{id}), nil)
	if obj(response.Get("value")).Get("storage") != true {
		t.Fatal("later accepted profile observations were discarded", string(Encode(response)))
	}
}
