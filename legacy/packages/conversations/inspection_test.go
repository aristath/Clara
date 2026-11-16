package conversations

import (
	"crypto/sha256"

	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func inspectionFixture(t *testing.T, command string, autonomous bool) (*Object, string) {
	t.Helper()
	root := t.TempDir()
	directory := filepath.Join(root, "clara", "chats")
	chat := testChat()
	id := "thought"
	meta := New("system", New("kind", "inner_thought", "ownerUserId", "clara"), "innerThought", New("status", "active", "source", New("userId", "user-1", "sessionId", "source")))
	if autonomous {
		id = "own-time"
		meta = New("system", New("kind", "autonomy", "autonomyKind", "generic", "ownerUserId", "clara"))
		if err := os.MkdirAll(filepath.Join(root, "clara", "autonomy"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "clara", "autonomy", "generic.json"), []byte(`{"nextWakeAt":100,"completedAt":20,"lastRestMinutes":30,"cycle":null}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	obj(chat.Get("metadata")).Merge(New("id", id, "meta", meta))
	obj(arr(chat.Get("messages"))[0]).Set("session_id", id)
	if _, err := Write(directory, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	source := testChat()
	obj(source.Get("metadata")).Set("id", "source")
	obj(arr(source.Get("messages"))[0]).Set("session_id", "source")
	if _, err := Write(filepath.Join(root, "user-1", "chats"), source, true, "", ""); err != nil {
		t.Fatal(err)
	}
	return New("op", "autonomy", "action", "inspect", "command", command, "id", id, "directory", directory, "sourceDirectory", filepath.Join(root, "user-1", "chats"), "scheduleDirectory", filepath.Join(root, "clara"), "primaryUserId", "user-1", "unlocked", New()), root
}
func inspectionDisk(t *testing.T, root string) string {
	t.Helper()
	state := New()
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		value := New("mode", int(info.Mode()))
		if !entry.IsDir() {
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			value.Set("hash", fmt.Sprintf("%x", sha256.Sum256(data)))
			fingerprint, err := Fingerprint(path)
			if err != nil {
				return err
			}
			value.Set("fingerprint", fingerprint)
		}
		state.Set(path, value)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(Encode(state))
}
func TestInspectionReadOnlyConcurrentViews(t *testing.T) {
	request, root := inspectionFixture(t, "detail", false)
	before := inspectionDisk(t, root)
	var wg sync.WaitGroup
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reply := obj(autonomy(request))
			if reply.Get("error") != nil {
				t.Error(reply.Get("error"))
				return
			}
			if obj(obj(reply.Get("value")).Get("session")).Get("id") != "thought" || len(arr(obj(reply.Get("value")).Get("messages"))) != 1 {
				t.Error("inspection lost the current session or its message")
			}
		}()
	}
	wg.Wait()
	if after := inspectionDisk(t, root); after != before {
		t.Fatal("Inspection changed canonical files or metadata")
	}
}
func TestInspectionKnownDirectoryRestoration(t *testing.T) {
	request, root := inspectionFixture(t, "sessions", false)
	reply := obj(autonomy(request))
	if reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	request.Set("guard", reply.Get("guard"))
	path := str(request.Get("directory"))
	saved := filepath.Join(root, "unavailable")
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	failed := obj(autonomy(request))
	if failed.Get("error") == nil || failed.Get("storage") != true {
		t.Fatal("Known unavailable directory became empty inspection")
	}
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	before := inspectionDisk(t, root)
	restored := obj(autonomy(request))
	if restored.Get("error") != nil {
		t.Fatal(restored.Get("error"))
	}
	if !j.DeepEqual(restored.Get("value"), reply.Get("value")) {
		t.Fatal("Restored storage did not resume the same view")
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Inspection recovery wrote files")
	}
}

func TestInspectionScheduleObservationDoesNotConfirmPublication(t *testing.T) {
	request, root := inspectionFixture(t, "detail", true)
	before := inspectionDisk(t, root)
	reply := obj(autonomy(request))
	if reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	path := filepath.Join(root, "clara/autonomy/generic.json")
	guard := obj(reply.Get("guard"))
	if obj(guard.Get("files")).Get(path) != true {
		t.Fatal("Read-only observation must remember availability without confirming publication")
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Read-only schedule inspection changed files")
	}
	owner := &autonomyRequest{q: New(), guard: guard}
	if _, err := owner.readSchedule(path); err != nil {
		t.Fatal(err)
	}
	if !isString(obj(guard.Get("files")).Get(path)) {
		t.Fatal("Normal owner read did not confirm the unconfirmed observation")
	}
}

func inspectionEdit(t *testing.T, directory, id string, change func(*Object)) {
	t.Helper()
	row, err := Read(directory, id)
	if err != nil || row == nil {
		t.Fatal("Inspection fixture source missing", id, err)
	}
	chat := obj(clone(row.Get("chat")))
	change(chat)
	if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
}

func TestInspectionKeepsRawTranscriptPayloadsAndPhysicallyBoundLegacyStateReadOnly(t *testing.T) {
	q, root := inspectionFixture(t, "detail", false)
	directory := str(q.Get("directory"))
	content := New("version", 2, "parts", []any{New("type", "text", "text", "<think>Literal reasoning</think>\n🌿"), New("type", "tool_result", "id", "call", "name", "read_file", "result", "Exact saved result", "error", true)})
	inspectionEdit(t, directory, "thought", func(chat *Object) {
		message := obj(arr(chat.Get("messages"))[0])
		message.Set("content", content)
		message.Set("state", "streaming")
		obj(obj(chat.Get("metadata")).Get("meta")).Set("innerThought", New("status", "paused", "pauseReason", "Repeated identical generations", "source", New("userId", "user-1", "sessionId", "source")))
		chat.Set("state", New(
			"runs", New("accepted-run", New("id", "accepted-run", "refId", "thought", "status", "running"), "foreign", New("id", "foreign", "refId", "other")),
			"results", New("0", New("id", "0", "sessionId", "thought", "content", "Exact large output", "sizeBytes", 18, "expiresAt", 99), "alien", New("id", "alien", "sessionId", "other", "content", "Foreign output")),
		))
	})
	inspectionEdit(t, str(q.Get("sourceDirectory")), "source", func(chat *Object) {
		obj(obj(chat.Get("metadata")).Get("meta")).Set("innerContributions", []any{New("id", "thought", "text", "What I returned", "createdAt", 42)})
	})
	actions := filepath.Join(root, "clara/actions")
	t.Cleanup(func() { jobTestValue(t, actions, "close") })
	input := jobTestInput()
	input.Set("owner", New("userId", "clara", "sessionId", "thought", "runId", "accepted-run", "workspace", "/tmp"))
	job := obj(jobTestValue(t, actions, "create", input))
	jobTestValue(t, actions, "finish", job.Get("id"), "succeeded", New("ok", true, "text", "The complete saved result"))
	query := func(command, key string) *Object {
		t.Helper()
		reply := obj(autonomy(q.Copy().Merge(New("command", command, "key", key))))
		if reply.Has("error") {
			t.Fatal("Inspection failed", string(Encode(reply)))
		}
		q.Set("guard", reply.Get("guard"))
		return obj(reply.Get("value"))
	}
	before := inspectionDisk(t, root)
	detail := query("detail", "")
	if message := obj(arr(detail.Get("messages"))[0]); !j.DeepEqual(message.Get("content"), content) || message.Get("state") != "streaming" {
		t.Fatal("Inspection rewrote transcript data", string(Encode(detail)))
	}
	if obj(detail.Get("session")).Get("pauseReason") != "Repeated identical generations" || obj(detail.Get("contribution")).Get("text") != "What I returned" {
		t.Fatal("Private provenance or returned thought lost", string(Encode(detail)))
	}
	if rows := arr(detail.Get("runs")); len(rows) != 1 || obj(rows[0]).Get("id") != "accepted-run" {
		t.Fatal("Foreign run entered selected history", string(Encode(detail)))
	}
	if len(arr(detail.Get("results"))) != 1 {
		t.Fatal("Unbound legacy rows entered inspection", string(Encode(detail)))
	}
	if query("result", "0").Get("content") != "Exact large output" {
		t.Fatal("Legacy result content lost")
	}
	for _, key := range []string{"alien", "../0"} {
		if num(query("result", key).Get("status")) != 404 {
			t.Fatal("Foreign result exposed", key)
		}
	}
	result := query("job", str(job.Get("id")))
	if obj(result.Get("job")).Get("status") != "succeeded" || obj(result.Get("job")).Get("deliveredAt") != nil || obj(result.Get("arguments")).Get("text") != "one action 🌿" || obj(result.Get("result")).Get("text") != "The complete saved result" || result.Get("resultAvailable") != true {
		t.Fatal("Inspection lost or delivered canonical payloads", string(Encode(result)))
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Inspection changed original files")
	}
	inspectionEdit(t, directory, "thought", func(chat *Object) {
		for _, items := range actionMaps(chat) {
			for _, key := range items.Keys() {
				action := obj(items.Get(key))
				obj(action.Get("payloads")).Del("args.json")
				obj(action.Get("payloads")).Del("result.json")
			}
		}
	})
	result = query("job", str(job.Get("id")))
	if result.Get("arguments") != nil || result.Get("result") != nil || result.Get("resultAvailable") != false {
		t.Fatal("Missing payload was reconstructed", string(Encode(result)))
	}
	inspectionEdit(t, directory, "thought", func(chat *Object) {
		for _, items := range actionMaps(chat) {
			for _, key := range items.Keys() {
				obj(obj(obj(items.Get(key)).Get("meta")).Get("owner")).Set("sessionId", "other")
			}
		}
	})
	if len(arr(query("detail", "").Get("jobs"))) != 0 || num(query("job", str(job.Get("id"))).Get("status")) != 404 {
		t.Fatal("Action bound to another physical session was exposed")
	}
}

func TestInspectionKeepsWorkerAndSourceBoundariesAndIsolatesDamagedHistory(t *testing.T) {
	q, root := inspectionFixture(t, "detail", false)
	directory, source := str(q.Get("directory")), str(q.Get("sourceDirectory"))
	for _, id := range []string{"worker", "orphan", "ordinary"} {
		chat := testChat()
		obj(chat.Get("metadata")).Set("id", id)
		obj(arr(chat.Get("messages"))[0]).Set("session_id", id)
		if id != "ordinary" {
			parent := "thought"
			if id == "orphan" {
				parent = "missing"
			}
			obj(chat.Get("metadata")).Set("meta", New("system", New("kind", "worker", "jobId", "branch", "ownerUserId", "clara", "parentSessionId", parent)))
		}
		if _, err := Write(directory, chat, true, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	query := func(command, id string) *Object {
		t.Helper()
		reply := obj(autonomy(q.Copy().Merge(New("command", command, "id", id))))
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
		q.Set("guard", reply.Get("guard"))
		return obj(reply.Get("value"))
	}
	before := inspectionDisk(t, root)
	detail := query("detail", "thought")
	if rows := arr(detail.Get("children")); len(rows) != 1 || obj(rows[0]).Get("id") != "worker" {
		t.Fatal("Delegated scope lost", string(Encode(detail)))
	}
	if obj(query("detail", "worker").Get("session")).Get("kind") != "worker" {
		t.Fatal("Child kind lost")
	}
	if rows := arr(query("sessions", "").Get("sessions")); len(rows) != 1 || obj(rows[0]).Get("id") != "thought" {
		t.Fatal("Unrelated/private worker became an inspector root")
	}
	for _, id := range []string{"orphan", "ordinary", "missing", "../thought"} {
		if num(query("detail", id).Get("status")) != 404 {
			t.Fatal("Unrelated private source exposed", id)
		}
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Read-only worker/source inspection wrote files")
	}
	inspectionEdit(t, source, "source", func(chat *Object) { obj(obj(chat.Get("metadata")).Get("meta")).Set("privacy", New("private", true)) })
	if obj(obj(query("detail", "thought").Get("session")).Get("source")).Get("status") != "inaccessible" {
		t.Fatal("Locked source exposed")
	}
	inspectionEdit(t, directory, "thought", func(chat *Object) {
		obj(obj(obj(chat.Get("metadata")).Get("meta")).Get("innerThought")).Set("source", New("userId", "other", "sessionId", "source"))
	})
	if obj(obj(query("detail", "thought").Get("session")).Get("source")).Get("status") != "inaccessible" {
		t.Fatal("Foreign source profile exposed")
	}
	path, _ := Path(directory, "thought")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("damaged private history"), 0600); err != nil {
		t.Fatal(err)
	}
	before = inspectionDisk(t, root)
	if len(arr(query("sessions", "").Get("warnings"))) == 0 {
		t.Fatal("Damaged history became authoritative absence")
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Inspection rewrote damaged files")
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if obj(query("detail", "thought").Get("session")).Get("kind") != "thought" {
		t.Fatal("Repaired source did not recover")
	}
}

func TestInspectionPreservesArrayRepresentedLegacyStateWithoutRewritingIt(t *testing.T) {
	q, root := inspectionFixture(t, "detail", false)
	path, err := Path(str(q.Get("directory")), "thought")
	if err != nil {
		t.Fatal(err)
	}
	state := New("runs", []any{New("id", "legacy-run", "refId", "thought", "status", "running", "createdAt", 1, "updatedAt", 2, "error", nil)}, "queue", []any{New("id", 1, "session_id", "thought", "status", "queued", "run_id", nil, "error", nil)}, "results", []any{New("id", "0", "sessionId", "thought", "content", "Legacy result", "sizeBytes", 13, "expiresAt", 99)})
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// Legacy collections still occupy the current document's state section.
	text := strings.Replace(string(data), "<!-- clara:message -->", section("state", state, "")+"<!-- clara:message -->", 1)
	if text == string(data) {
		t.Fatal("Fixture message boundary missing")
	}
	if err := os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	before := inspectionDisk(t, root)
	reply := obj(autonomy(q))
	view := obj(reply.Get("value"))
	if reply.Has("error") || len(arr(view.Get("runs"))) != 1 || len(arr(view.Get("queue"))) != 1 || len(arr(view.Get("results"))) != 1 {
		t.Fatal("Legacy state was lost", string(Encode(reply)))
	}
	if !j.DeepEqual(arr(view.Get("queue"))[0], New("id", float64(1), "status", "queued", "runId", nil, "error", nil)) {
		t.Fatal("Legacy queue contract changed", string(Encode(view)))
	}
	result := obj(obj(autonomy(q.Copy().Merge(New("command", "result", "key", "0")))).Get("value"))
	if result.Get("content") != "Legacy result" {
		t.Fatal("Legacy result lost", string(Encode(result)))
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Read-only inspection rewrote legacy state")
	}
}

func TestInspectionSelectsEachActiveTopicScheduleWithoutSubstitutingGeneralRest(t *testing.T) {
	q, root := inspectionFixture(t, "detail", true)
	c := &autonomyClient{t: t}
	for index, topic := range []string{"garden.md", "news.md"} {
		id := strings.TrimSuffix(topic, ".md")
		chat := testChat()
		obj(chat.Get("metadata")).Merge(New("id", id, "meta", New("system", New("kind", "autonomy", "autonomyKind", "generic", "ownerUserId", "clara", "topic", topic))))
		obj(arr(chat.Get("messages"))[0]).Set("session_id", id)
		if _, err := Write(str(q.Get("directory")), chat, true, "", ""); err != nil {
			t.Fatal(err)
		}
		scope := New("kind", "generic", "userId", "clara", "topic", topic)
		fields := New("directory", q.Get("scheduleDirectory"), "scope", scope, "runId", id, "now", 1000)
		c.ok("schedule", fields.Copy().Merge(New("command", "begin")))
		c.ok("schedule", fields.Copy().Merge(New("command", "request", "id", "rest", "minutes", 20+index*10)))
		c.ok("schedule", fields.Copy().Merge(New("command", "complete", "now", 2000, "intervalMs", 1000)))
	}
	before := inspectionDisk(t, root)
	for index, id := range []string{"garden", "news"} {
		reply := obj(autonomy(q.Copy().Merge(New("id", id))))
		schedule := obj(obj(reply.Get("value")).Get("schedule"))
		if reply.Has("error") || num(schedule.Get("nextWakeAt")) != float64(2000+(20+index*10)*60000) {
			t.Fatal("Topic inspection substituted another rest", id, string(Encode(reply)))
		}
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("Topic inspection changed schedules")
	}
	inspectionEdit(t, str(q.Get("directory")), "garden", func(chat *Object) { obj(chat.Get("metadata")).Set("archived_at", 5000) })
	reply := obj(autonomy(q.Copy().Merge(New("id", "garden"))))
	if reply.Has("error") || obj(reply.Get("value")).Get("schedule") != nil {
		t.Fatal("Archived history received an active schedule", string(Encode(reply)))
	}
}
