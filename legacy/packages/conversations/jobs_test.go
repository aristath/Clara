package conversations

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	storage "github.com/aristath/go-storage"
)

func TestJobRetirementDoesNotRetainStandaloneHistory(t *testing.T) {
	root := jobTestRoot(t)
	input := jobTestInput()
	obj(input.Get("owner")).Del("sessionId")
	unfinished := obj(jobTestValue(t, root, "create", input))
	f, err := openJobFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"succeeded", "failed", "cancelled", "unknown"} {
		input.Set("callId", status)
		job := obj(jobTestValue(t, root, "create", input))
		jobTestValue(t, root, "finish", job.Get("id"), status, New("ok", status == "succeeded", "text", "Handed off"))
		jobTestValue(t, root, "markDelivered", job.Get("id"))
		if len(f.known) != 1 || f.known[str(unfinished.Get("id"))] == nil {
			t.Fatalf("%s retirement retained history or forgot unfinished work", status)
		}
		if len(f.retained) != 1 || f.retained[str(unfinished.Get("id"))] == nil {
			t.Fatal("retirement discarded an unfinished job's recovery guard")
		}
		if obj(jobTestValue(t, root, "getMetadata", job.Get("id"))) != nil {
			t.Fatal("retired job remains visible")
		}
	}
}

func TestJobPublicationPreservesConcurrentChatEdits(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	id := str(job.Get("id"))
	f, err := openJobFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := Read(f.chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	action := obj(clone(obj(obj(snapshot.Get("chat")).Get("actions")).Get(id)))
	result := New("ok", true, "text", "Already produced once 🌿", "data", New("saved", true))
	meta := obj(action.Get("meta"))
	meta.Set("revision", 1)
	meta.Set("status", "succeeded")
	meta.Set("resultRevision", 1)
	meta.Set("summary", JobSummary(obj(job.Get("args")), result))
	obj(action.Get("payloads")).Set("result.json", New("revision", 1, "value", result))
	before := string(Encode(action))
	path := filepath.Join(f.chats, "chat.md")
	text, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte(strings.Replace(string(text), "Exact words", "Edited outside Clara", 1)), 0600); err != nil {
		t.Fatal(err)
	}
	err = f.publish(id, "chat", action, nil, str(snapshot.Get("fingerprint")))
	var unavailable *JobStorageError
	if !errors.As(err, &unavailable) {
		t.Fatalf("conflict is not retryable: %v", err)
	}
	if string(Encode(action)) != before {
		t.Fatal("failed publication changed the returned outcome")
	}
	if obj(jobTestValue(t, root, "getMetadata", id)).Get("status") != "queued" {
		t.Fatal("conflicting outcome was published")
	}
	text, err = os.ReadFile(path)
	if err != nil || !strings.Contains(string(text), "Edited outside Clara") {
		t.Fatal("concurrent edit was overwritten")
	}
	// Retry the same saved action against a fresh conversation snapshot.
	if err = f.publish(id, "chat", action, nil, ""); err != nil {
		t.Fatal(err)
	}
	if got := obj(jobTestValue(t, root, "getResult", id)); got.Get("ok") != result.Get("ok") || got.Get("text") != result.Get("text") || string(Encode(got.Get("data"))) != string(Encode(result.Get("data"))) {
		t.Fatalf("returned outcome lost: %s", Encode(got))
	}
	text, err = os.ReadFile(path)
	if err != nil || !strings.Contains(string(text), "Edited outside Clara") {
		t.Fatal("retry lost the external edit")
	}
}

func TestJobInventoryRecoversAfterDiscoveryFailure(t *testing.T) {
	root := jobTestRoot(t)
	chatJob := obj(jobTestValue(t, root, "create", jobTestInput()))
	standalone := jobTestInput()
	standalone.Set("callId", "standalone")
	obj(standalone.Get("owner")).Del("sessionId")
	jobTestValue(t, root, "create", standalone)
	jobTestValue(t, root, "close")
	blocker := filepath.Join(root, "needs-repair.txt")
	if err := os.WriteFile(blocker, []byte("unexpected source"), 0600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		reply, err := jobTestRequest(root, "files.ensure")
		if err != nil || !reply.Has("error") {
			t.Fatal("unavailable inventory was reported complete")
		}
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "files.ensure")
	if rows := arr(jobTestValue(t, root, "listMetadata")); len(rows) != 2 {
		t.Fatalf("lost work or duplicated a scan: %s", Encode(rows))
	}
	if got := obj(jobTestValue(t, root, "getMetadata", chatJob.Get("id"))); got.Get("status") != "queued" {
		t.Fatal("original work was lost")
	}
	input := jobTestInput()
	input.Set("callId", "after-repair")
	jobTestValue(t, root, "create", input)
	available, err := runJobRequest(New("method", "available", "roots", []any{root}))
	if err != nil || !truth(obj(available).Get("value")) {
		t.Fatal("repaired inventory still blocked resources")
	}
}

func TestJobInventorySkipsInterruptedAtomicWrites(t *testing.T) {
	// The subprocess exits without running AtomicWrite's cleanup defers, just
	// as a terminated worker can leave an unpublished file behind.
	if len(os.Args) > 2 && os.Args[len(os.Args)-2] == "--interrupt-storage-write" {
		_, err := storage.AtomicWrite(os.Args[len(os.Args)-1], []byte("unaccepted staged bytes"), func(string, string) error {
			os.Exit(42)
			return nil
		}, (*os.File).Sync)
		t.Fatalf("publication boundary was not reached: %v", err)
	}
	root := jobTestRoot(t)
	chatJob := obj(jobTestValue(t, root, "create", jobTestInput()))
	input := jobTestInput()
	input.Set("callId", "standalone")
	obj(input.Get("owner")).Del("sessionId")
	standalone := obj(jobTestValue(t, root, "create", input))
	path := filepath.Join(root, str(standalone.Get("id"))+".md")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "close")
	command := exec.Command(os.Args[0], "-test.run=^TestJobInventorySkipsInterruptedAtomicWrites$", "--", "--interrupt-storage-write", path)
	output, err := command.CombinedOutput()
	var exited *exec.ExitError
	if !errors.As(err, &exited) || exited.ExitCode() != 42 {
		t.Fatalf("writer did not exit at publication: %v %s", err, output)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	orphan := ""
	for _, entry := range entries {
		if storage.IsTemporaryName(entry.Name()) {
			if orphan != "" {
				t.Fatal("multiple interrupted writes", entries)
			}
			orphan = filepath.Join(root, entry.Name())
		}
	}
	if orphan == "" {
		t.Fatal("actual interrupted write did not leave a recognizable artifact", entries)
	}
	if current, err := os.ReadFile(path); err != nil || !bytes.Equal(current, original) {
		t.Fatal("accepted action changed", err)
	}
	// Reopening must discover both accepted actions with the actual orphan left
	// in place. Staged bytes are never treated as a third action.
	if rows := arr(jobTestValue(t, root, "listMetadata")); len(rows) != 2 {
		t.Fatalf("temporary file changed admission: %s", Encode(rows))
	}
	for _, job := range []*Object{chatJob, standalone} {
		if row := obj(jobTestValue(t, root, "getMetadata", job.Get("id"))); row.Get("status") != "queued" {
			t.Fatal("accepted action not recovered", row)
		}
	}
	other := jobTestRoot(t)
	jobTestValue(t, other, "create", jobTestInput())
	available, err := runJobRequest(New("method", "available", "roots", []any{root, other}))
	if err != nil || !truth(obj(available).Get("value")) {
		t.Fatal("interrupted write blocked resource admission", err, available)
	}
	next := jobTestInput()
	next.Set("callId", "after-restart")
	obj(next.Get("owner")).Del("sessionId")
	jobTestValue(t, root, "create", next)
	if rows := arr(jobTestValue(t, root, "listMetadata")); len(rows) != 3 {
		t.Fatal("new work was not admitted", Encode(rows))
	}
	if _, err = os.Stat(orphan); err != nil {
		t.Fatal("discovery removed the artifact instead of ignoring it", err)
	}
}

func jobTestRequest(root, method string, args ...any) (*Object, error) {
	value, err := runJobRequest(New("root", root, "method", method, "args", args, "now", 1700000000000, "retained", []any{}))
	if err != nil {
		return nil, err
	}
	return obj(value), nil
}
func jobTestValue(t *testing.T, root, method string, args ...any) any {
	t.Helper()
	reply, err := jobTestRequest(root, method, args...)
	if err != nil {
		t.Fatal(err)
	}
	if reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	return reply.Get("value")
}
func jobTestRoot(t *testing.T) string {
	t.Helper()
	base := t.TempDir()
	if _, err := Write(filepath.Join(base, "chats"), testChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(base, "actions")
	t.Cleanup(func() { jobTestValue(t, root, "close") })
	return root
}
func jobTestInput() *Object {
	return New("name", "write_file", "callId", "call", "args", New("text", "one action 🌿"), "owner", New("userId", "user-1", "sessionId", "chat", "runId", "run", "workspace", "/workspace"), "resources", []any{"gpu"}, "dependencies", []any{})
}
func TestJobConcurrentAdmissionAndClaim(t *testing.T) {
	root := jobTestRoot(t)
	const workers = 12
	ids := make(chan string, workers)
	failures := make(chan any, workers)
	var pending sync.WaitGroup
	for range workers {
		pending.Add(1)
		go func() {
			defer pending.Done()
			reply, err := jobTestRequest(root, "create", jobTestInput())
			if err != nil {
				failures <- err
				return
			}
			if reply.Has("error") {
				failures <- reply.Get("error")
				return
			}
			ids <- str(obj(reply.Get("value")).Get("id"))
		}()
	}
	pending.Wait()
	close(ids)
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	id := ""
	for next := range ids {
		if id != "" && id != next {
			t.Fatal("admitted duplicate external work")
		}
		id = next
	}
	claims := make(chan bool, workers)
	for range workers {
		pending.Add(1)
		go func() {
			defer pending.Done()
			reply, err := jobTestRequest(root, "claim", id)
			if err != nil || reply.Has("error") {
				claims <- false
				return
			}
			claims <- truth(reply.Get("value"))
		}()
	}
	pending.Wait()
	close(claims)
	count := 0
	for claimed := range claims {
		if claimed {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("claims: %d", count)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("chat action created a companion directory")
	}
	jobTestValue(t, root, "close")
	row := obj(jobTestValue(t, root, "get", id))
	if row.Get("status") != "running" || obj(row.Get("args")).Get("text") != "one action 🌿" {
		t.Fatalf("lost accepted work: %s", Encode(row))
	}
}
func TestJobIsolationAndRepairAfterCacheLoss(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	path := filepath.Join(filepath.Dir(root), "chats", "chat.md")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "close")
	available, err := runJobRequest(New("method", "available", "roots", []any{root}))
	if err != nil || truth(obj(available).Get("value")) {
		t.Fatal("lost inventory was treated as available")
	}
	other := jobTestRoot(t)
	good := obj(jobTestValue(t, other, "create", jobTestInput()))
	if good.Get("status") != "queued" {
		t.Fatal("healthy owner did not remain usable")
	}
	reply, err := jobTestRequest(root, "get", job.Get("id"))
	if err != nil || !truth(reply.Get("storage")) {
		t.Fatal("missing work did not retain its recovery error")
	}
	available, err = runJobRequest(New("method", "available", "roots", []any{other}))
	if err != nil || !truth(obj(available).Get("value")) {
		t.Fatal("an unrelated cached inventory blocked the healthy execution owner", available, err)
	}
	available, err = runJobRequest(New("method", "available", "roots", []any{root, other}))
	if err != nil || truth(obj(available).Get("value")) {
		t.Fatal("an unavailable profile allowed resource admission in its own host", available, err)
	}
	if err = os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	recovered := obj(jobTestValue(t, root, "get", job.Get("id")))
	if recovered.Get("status") != "queued" {
		t.Fatal("repair did not recover the original job")
	}
	available, err = runJobRequest(New("method", "available", "roots", []any{root, other}))
	if err != nil || !truth(obj(available).Get("value")) {
		t.Fatal("repair did not restore resource admission")
	}
}

func TestImageSubmissionSurvivesActionReload(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	id := str(job.Get("id"))
	state := New("started", true, "jobId", "backend-image")
	jobTestValue(t, root, "saveCheckpoint", id, New("image-submission.json", state))
	jobTestValue(t, root, "close")
	restored := obj(jobTestValue(t, root, "readCheckpoint", id, "image-submission.json"))
	if string(Encode(restored)) != string(Encode(state)) {
		t.Fatalf("Image submission was not retained: %s", Encode(restored))
	}
}

func TestVideoSubmissionSurvivesReloadAndDropsBytesAfterAcceptance(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	id := str(job.Get("id"))
	state := New("input", New("id", id, "prompt", "Frozen scene", "start_frame", New("mime", "image/png", "base64", "frozen-bytes")))
	jobTestValue(t, root, "saveCheckpoint", id, New("video-submission.json", state))
	jobTestValue(t, root, "close")
	restored := obj(jobTestValue(t, root, "readCheckpoint", id, "video-submission.json"))
	if string(Encode(restored)) != string(Encode(state)) {
		t.Fatalf("Video submission not retained: %s", Encode(restored))
	}
	jobTestValue(t, root, "saveCheckpoint", id, New("video-submission.json", New("accepted", true)))
	jobTestValue(t, root, "close")
	restored = obj(jobTestValue(t, root, "readCheckpoint", id, "video-submission.json"))
	if !truth(restored.Get("accepted")) || restored.Has("input") {
		t.Fatalf("Accepted checkpoint kept source bytes: %s", Encode(restored))
	}
}
