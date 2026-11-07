package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolResultPagingMatchesOriginalTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/tool-results-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, value := range arr(obj(fixture).Get("cases")) {
		row := obj(value)
		if row.Get("name") != "paging" {
			continue
		}
		for _, value := range arr(row.Get("steps")) {
			step := obj(value)
			if !strings.HasPrefix(str(step.Get("label")), "[") {
				continue
			}
			arguments, err := Decode([]byte(str(step.Get("label"))))
			if err != nil {
				t.Fatal(err)
			}
			args := arr(arguments)
			got := toolResultPage(str(args[0]), num(args[1]), num(args[2]), num(args[3]))
			got.Set("ok", true)
			obj(got.Get("data")).Set("resultId", "result-id")
			if !j.DeepEqual(got, step.Get("value")) {
				t.Fatalf("%s: got %s; want %s", step.Get("label"), Encode(got), Encode(step.Get("value")))
			}
			checked++
		}
	}
	if checked != 7 {
		t.Fatalf("Only checked %d of 7 original page decisions", checked)
	}
}

func toolResultFrame(root, command string) *Object {
	return New("directory", filepath.Join(filepath.Dir(root), "chats"), "userId", "user-1", "sessionId", "chat", "command", command, "now", 1700000000000, "offset", 0, "maximum", 16000, "budget", 12000)
}

func TestMaterializedContextRetainsExactOutputAndReference(t *testing.T) {
	root := jobTestRoot(t)
	jobTestValue(t, root, "create", jobTestInput()) // establish the canonical conversation
	content := strings.Repeat("Exact α😀\n", 2000)
	q := toolResultFrame(root, "materialize-context").Merge(New("input", New("sessionId", "chat", "messageId", 1, "toolCallId", "saved", "result", content)))
	first := obj(jobTestValue(t, root, "toolContext", q))
	file := obj(first.Get("file"))
	if file == nil || file.Has("content") || !strings.Contains(str(first.Get("contextResult")), "read_tool_result(result_id=\""+str(file.Get("id"))+"\"") {
		t.Fatalf("Missing exact saved output/reference: %s", Encode(first))
	}
	second := obj(jobTestValue(t, root, "toolContext", q))
	if !j.DeepEqual(first, second) {
		t.Fatal("Retry changed the accepted result or its reference")
	}
	recovered, offset := "", any(float64(0))
	for {
		read := obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "read", "id", file.Get("id"), "offset", offset, "maximum", 16000, "budget", 2048))))
		recovered += str(read.Get("text"))
		next := obj(read.Get("data")).Get("nextOffset")
		if next == nil {
			break
		}
		if num(next) <= num(offset) {
			t.Fatal("Result pagination made no progress")
		}
		offset = next
	}
	if recovered != content {
		t.Fatal("Saved result did not retain the exact Unicode output")
	}
}

func TestMaterializedCanonicalReferenceNeedsNoStorage(t *testing.T) {
	content := strings.Repeat("α😀", 4000)
	input := New("result", content, "resultId", "job:accepted:result", "resultUpdatedAt", 123, "maxContextBytes", 2000)
	// A direct result reference is pure: no directory, job owner or bootstrap.
	reply := obj(autonomy(New("action", "toolResults", "command", "materialize-context", "input", input)))
	value := obj(reply.Get("value"))
	text := str(value.Get("contextResult"))
	if reply.Get("error") != nil || value.Get("file") != nil || !strings.Contains(text, "Saved result: job:accepted:result; version=123.") || len(j.UTF8(text)) > 2000 {
		t.Fatalf("Canonical projection requires storage or exceeds budget: %s", Encode(reply))
	}
}

func TestCheckpointPartsPreserveOrderedNativeObservations(t *testing.T) {
	first := toolCheckpointPrefix + "checkpoint:first\n{\"jobs\":[\"α😀\"]}"
	second := toolCheckpointPrefix + "checkpoint:second\n{}"
	reply := obj(autonomy(New("action", "toolResults", "command", "checkpoint-parts", "messages", []any{
		New("role", "system", "content", first), New("role", "tool", "content", "Other tool output"), New("role", "system", "content", second), New("content", []any{}),
	})))
	parts := arr(reply.Get("value"))
	if reply.Get("error") != nil || len(parts) != 2 || obj(parts[0]).Get("id") != "checkpoint:first" || obj(parts[0]).Get("result") != first || obj(parts[1]).Get("id") != "checkpoint:second" || obj(parts[1]).Get("result") != second {
		t.Fatalf("Checkpoint observations changed or required storage: %s", Encode(reply))
	}
}

func TestCheckpointCollapseUsesCanonicalVersionsAndMessagePositions(t *testing.T) {
	root := jobTestRoot(t)
	q := toolResultFrame(root, "checkpoint-create")
	checkpoints := []any{}
	for _, call := range []string{"first", "second"} {
		job := obj(jobTestValue(t, root, "create", jobTestInput().Merge(New("callId", call))))
		jobTestValue(t, root, "finish", job.Get("id"), "succeeded", New("ok", true, "text", "Accepted "+call))
		checkpoints = append(checkpoints, jobTestValue(t, root, "toolContext", q.Copy().Merge(New("ids", []any{job.Get("id")}))))
	}
	first := New("role", "system", "name", "clara_runtime", "content", toolCheckpointPrefix+str(checkpoints[0])+"\nold presentation", "retained", "first")
	other := New("role", "system", "content", "Other runtime observation")
	collapse := q.Copy().Merge(New("command", "checkpoint-collapse", "budget", 1500, "messages", []any{other, first, New("role", "user", "content", []any{}), New("role", "system", "content", toolCheckpointPrefix+str(checkpoints[1])+"\nstale presentation")}))
	result := obj(jobTestValue(t, root, "toolContext", collapse))
	message := obj(result.Get("message"))
	if !j.DeepEqual(result.Get("indexes"), []any{float64(1), float64(3)}) || result.Get("publish") != true || message.Get("name") != "clara_runtime" || message.Get("retained") != "first" {
		t.Fatalf("Collapsed wrong observations: %s", Encode(result))
	}
	text := str(message.Get("content"))
	id := strings.SplitN(strings.TrimPrefix(text, toolCheckpointPrefix), "\n", 2)[0]
	page := obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-page", "id", id))))
	if page.Get("total") != float64(2) || len(j.UTF8(text)) > 1500 {
		t.Fatalf("Collapse lost accepted results or its active budget: %s", Encode(result))
	}
	single := obj(jobTestValue(t, root, "toolContext", collapse.Copy().Merge(New("messages", []any{other, message}))))
	if single.Get("publish") != false || !j.DeepEqual(single.Get("indexes"), []any{float64(1)}) || !strings.HasPrefix(str(obj(single.Get("message")).Get("content")), toolCheckpointPrefix+id+"\n") {
		t.Fatal("A single checkpoint was replaced with a new manifest")
	}
	if value := jobTestValue(t, root, "toolContext", collapse.Copy().Merge(New("messages", []any{other}))); value != nil {
		t.Fatal("An ordinary observation fabricated a checkpoint")
	}
	foreign, err := jobTestRequest(root, "toolContext", collapse.Copy().Merge(New("sessionId", "foreign")))
	if err != nil || obj(foreign).Get("error") == nil {
		t.Fatal("Checkpoint collapse crossed its canonical conversation")
	}
}

func TestCanonicalResultReferenceUsesNullishPresentationBudget(t *testing.T) {
	reply := obj(autonomy(New("action", "toolResults", "command", "materialize-context", "input", New("result", "Exact short result", "resultId", "job:accepted:result", "maxContextBytes", nil))))
	value := obj(reply.Get("value"))
	if reply.Get("error") != nil || value.Get("contextResult") != "Exact short result\nSaved result: job:accepted:result." || value.Get("file") != nil {
		t.Fatalf("Null changed the predecessor presentation default: %s", Encode(reply))
	}
}

func TestMaterializationOutageKeepsUsefulBoundedContext(t *testing.T) {
	root := jobTestRoot(t)
	jobTestValue(t, root, "create", jobTestInput())
	path := filepath.Join(filepath.Dir(root), "chats", "chat.md")
	if err := os.WriteFile(path, []byte("damaged conversation"), 0600); err != nil {
		t.Fatal(err)
	}
	q := toolResultFrame(root, "materialize-context").Merge(New("input", New("sessionId", "chat", "toolCallId", "saved", "result", strings.Repeat("α😀", 4000), "maxContextBytes", 2000)))
	value := obj(jobTestValue(t, root, "toolContext", q))
	text := str(value.Get("contextResult"))
	if value.Get("file") != nil || !strings.Contains(text, "Do not repeat the action.") || len(j.UTF8(text)) > 2000 {
		t.Fatalf("Outage lost useful bounded context: %s", Encode(value))
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "damaged conversation" {
		t.Fatal("Materialization overwrote damaged source storage")
	}
}

func TestToolResultPublicationsReconcileAcrossFreshJobOwners(t *testing.T) {
	for _, command := range []string{"materialize", "checkpoint-create", "checkpoint-ack", "retention-apply"} {
		t.Run(command, func(t *testing.T) {
			root := jobTestRoot(t)
			job := obj(jobTestValue(t, root, "create", jobTestInput()))
			jobTestValue(t, root, "finish", job.Get("id"), "succeeded", New("ok", true, "text", "Accepted once α😀"))
			q := toolResultFrame(root, command)
			if command == "materialize" || command == "retention-apply" {
				q.Set("input", New("sessionId", "chat", "messageId", 1, "toolCallId", "saved", "result", "Exact large result α😀"))
				q.Set("maxInlineTokens", 0)
			}
			if command == "checkpoint-create" || command == "checkpoint-ack" {
				q.Set("ids", []any{job.Get("id")})
			}
			if command == "checkpoint-ack" {
				id := jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-create")))
				page := jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-message", "id", id)))
				q.Set("contents", []any{page})
			}
			if command == "retention-apply" {
				jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "materialize")))
				row, _ := Read(str(q.Get("directory")), "chat")
				chat := obj(clone(row.Get("chat")))
				obj(chat.Get("metadata")).Set("archived_at", 1000)
				if _, err := Write(str(q.Get("directory")), chat, false, "", str(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
				q.Set("now", float64(1800000000000))
				plan := jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "retention-plan")))
				if len(arr(plan)) != 1 {
					t.Fatalf("Expected one retention intent: %s", Encode(plan))
				}
				q.Set("targets", plan)
			}
			first := jobTestValue(t, root, "toolContext", q)
			path, err := Path(str(q.Get("directory")), "chat")
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			jobTestValue(t, root, "close")
			q.Set("recovering", true)
			replayed := jobTestValue(t, root, "toolContext", q)
			after, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if string(before) != string(after) {
				t.Fatal("Replay repeated or changed the canonical publication")
			}
			if command == "retention-apply" && (num(first) != 1 || num(replayed) != 1) {
				t.Fatalf("Retention receipt count lost: %v %v", first, replayed)
			}
			if command == "checkpoint-create" && first != replayed {
				t.Fatal("Replay changed checkpoint identity")
			}
			if got := obj(jobTestValue(t, root, "getResult", job.Get("id"))); got.Get("text") != "Accepted once α😀" {
				t.Fatal("Accepted outcome was lost")
			}
			if obj(jobTestValue(t, root, "create", jobTestInput())).Get("id") != job.Get("id") {
				t.Fatal("Accepted work was admitted twice")
			}
		})
	}
}

func TestToolResultDamageIsScopedAndRetentionDoesNotInventAbsence(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	q := toolResultFrame(root, "materialize").Merge(New("maxInlineTokens", 0, "input", New("sessionId", "chat", "messageId", 1, "toolCallId", "saved", "result", "Healthy result")))
	saved := obj(jobTestValue(t, root, "toolContext", q))
	bad := filepath.Join(str(q.Get("directory")), "damaged.md")
	if err := os.WriteFile(bad, []byte("Unreadable unrelated history"), 0600); err != nil {
		t.Fatal(err)
	}
	read := q.Copy().Merge(New("command", "read", "id", obj(saved.Get("record")).Get("id")))
	if obj(jobTestValue(t, root, "toolContext", read)).Get("text") != "Healthy result" {
		t.Fatal("Unrelated damaged history blocked a healthy result")
	}
	create := q.Copy().Merge(New("command", "checkpoint-create", "ids", []any{job.Get("id")}))
	id := jobTestValue(t, root, "toolContext", create)
	jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-page", "id", id)))
	before, _ := os.ReadFile(bad)
	reply, err := jobTestRequest(root, "toolContext", q.Copy().Merge(New("command", "retention-plan", "now", float64(1800000000000))))
	if err != nil || !reply.Has("error") || !truth(reply.Get("storage")) {
		t.Fatalf("Incomplete retention inventory became authoritative: %s %v", Encode(reply), err)
	}
	after, _ := os.ReadFile(bad)
	if string(before) != string(after) {
		t.Fatal("Unrelated damaged source was overwritten")
	}
}

func TestToolResultRetentionPreservesNewPinsAndChangedRecords(t *testing.T) {
	for _, change := range []string{"result", "queue"} {
		t.Run(change, func(t *testing.T) {
			root := jobTestRoot(t)
			q := toolResultFrame(root, "materialize").Merge(New("maxInlineTokens", 0, "input", New("sessionId", "chat", "messageId", 1, "toolCallId", "saved", "result", "Exact retained result")))
			jobTestValue(t, root, "toolContext", q)
			directory := str(q.Get("directory"))
			row, _ := Read(directory, "chat")
			chat := obj(clone(row.Get("chat")))
			obj(chat.Get("metadata")).Set("archived_at", 1000)
			if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			q.Set("now", float64(1800000000000))
			plan := jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "retention-plan")))
			if len(arr(plan)) != 1 {
				t.Fatal("Missing retention plan")
			}
			if change == "result" {
				row, _ := Read(directory, "chat")
				chat := obj(clone(row.Get("chat")))
				for _, value := range obj(obj(chat.Get("state")).Get("results")).Values() {
					obj(value).Set("expiresAt", float64(1900000000000))
				}
				if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
			} else {
				c := autonomyClient{t: t}
				c.ok("queue", New("command", "accept", "directory", directory, "sessionId", "chat", "requestId", "newly-pinned", "content", `"Keep this result"`, "options", "{}", "now", float64(1800000000000)))
			}
			path, _ := Path(directory, "chat")
			before, _ := os.ReadFile(path)
			reply, err := jobTestRequest(root, "toolContext", q.Copy().Merge(New("command", "retention-apply", "targets", plan)))
			if err != nil || !reply.Has("error") {
				t.Fatal("Stale retention deleted useful work")
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("Stale retention changed canonical records")
			}
		})
	}
}

func TestToolResultDamagedEntriesRemainRepairable(t *testing.T) {
	for _, damage := range []string{"result-value", "result-content", "checkpoint-value", "checkpoint-jobs"} {
		t.Run(damage, func(t *testing.T) {
			root := jobTestRoot(t)
			job := obj(jobTestValue(t, root, "create", jobTestInput()))
			q := toolResultFrame(root, "materialize").Merge(New("maxInlineTokens", 0, "input", New("sessionId", "chat", "toolCallId", "saved", "result", "Exact output")))
			saved := obj(jobTestValue(t, root, "toolContext", q))
			resultID := str(obj(saved.Get("record")).Get("id"))
			checkpoint := str(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-create", "ids", []any{job.Get("id")}))))
			directory := str(q.Get("directory"))
			row, _ := Read(directory, "chat")
			chat := obj(clone(row.Get("chat")))
			state := obj(chat.Get("state"))
			switch damage {
			case "result-value":
				state.Ensure("results").Set(resultID, false)
			case "result-content":
				obj(state.Ensure("results").Get(resultID)).Set("content", "Damaged output")
			case "checkpoint-value":
				state.Ensure("checkpoints").Set(checkpoint, false)
			case "checkpoint-jobs":
				obj(state.Ensure("checkpoints").Get(checkpoint)).Set("job_ids", "Unreadable accepted work")
			}
			if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			path, _ := Path(directory, "chat")
			before, _ := os.ReadFile(path)
			commands := []*Object{q.Copy().Merge(New("command", "read", "id", resultID)), q.Copy().Merge(New("command", "retention-plan"))}
			if strings.HasPrefix(damage, "checkpoint") {
				commands = []*Object{q.Copy().Merge(New("command", "checkpoint-page", "id", checkpoint)), q.Copy().Merge(New("command", "checkpoint-prune"))}
				// A damaged manifest must not prevent reading this healthy result.
				if obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "read", "id", resultID)))).Get("text") != "Exact output" {
					t.Fatal("Healthy result was blocked")
				}
			}
			for _, command := range commands {
				reply, err := jobTestRequest(root, "toolContext", command)
				if err != nil || !reply.Has("error") || !truth(reply.Get("storage")) {
					t.Fatalf("Damage became authoritative absence: %s %v", Encode(reply), err)
				}
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("Damaged entries were overwritten")
			}
		})
	}
}

func TestToolResultFailedPublicationRetainsAcceptedWorkAndRetries(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("Filesystem permission failure requires an unprivileged user")
	}
	for _, command := range []string{"materialize", "checkpoint-create", "checkpoint-ack"} {
		t.Run(command, func(t *testing.T) {
			root := jobTestRoot(t)
			job := obj(jobTestValue(t, root, "create", jobTestInput()))
			jobTestValue(t, root, "finish", job.Get("id"), "succeeded", New("ok", true, "text", "Accepted once"))
			q := toolResultFrame(root, command).Merge(New("ids", []any{job.Get("id")}, "maxInlineTokens", 0, "input", New("sessionId", "chat", "toolCallId", "saved", "result", "Exact output")))
			if command == "checkpoint-ack" {
				id := jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-create")))
				q.Set("contents", []any{jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "checkpoint-message", "id", id)))})
			}
			directory := str(q.Get("directory"))
			path, _ := Path(directory, "chat")
			before, _ := os.ReadFile(path)
			if err := os.Chmod(directory, 0500); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(directory, 0700) })
			reply, err := jobTestRequest(root, "toolContext", q)
			if err != nil || !reply.Has("error") || !truth(reply.Get("storage")) {
				t.Fatalf("Failed publication reported success: %s %v", Encode(reply), err)
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("Failed publication changed canonical work")
			}
			if err := os.Chmod(directory, 0700); err != nil {
				t.Fatal(err)
			}
			q.Set("recovering", true)
			jobTestValue(t, root, "toolContext", q)
			if obj(jobTestValue(t, root, "getResult", job.Get("id"))).Get("text") != "Accepted once" {
				t.Fatal("Accepted outcome was lost")
			}
			if obj(jobTestValue(t, root, "create", jobTestInput())).Get("id") != job.Get("id") {
				t.Fatal("Accepted action was duplicated")
			}
		})
	}
}

func TestToolCheckpointStalePublicationPreservesNewAcknowledgements(t *testing.T) {
	for _, remove := range []bool{false, true} {
		root := jobTestRoot(t)
		job := obj(jobTestValue(t, root, "create", jobTestInput()))
		q := toolResultFrame(root, "checkpoint-create").Merge(New("ids", []any{job.Get("id")}))
		id := str(jobTestValue(t, root, "toolContext", q))
		directory := str(q.Get("directory"))
		row, _ := Read(directory, "chat")
		chat := obj(clone(row.Get("chat")))
		previous := obj(clone(obj(obj(chat.Get("state")).Get("checkpoints")).Get(id)))
		newer := obj(obj(obj(chat.Get("state")).Get("checkpoints")).Get(id))
		newer.Set("presented", true)
		newer.Set("versions", New(str(job.Get("id")), []any{float64(123)}))
		if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
			t.Fatal(err)
		}
		path, _ := Path(directory, "chat")
		before, _ := os.ReadFile(path)
		a := &autonomyRequest{q: q, guard: New("directories", New(), "files", New())}
		if err := a.checkpointWrite(id, previous, remove, previous); err == nil {
			t.Fatal("Stale manifest was published")
		}
		after, _ := os.ReadFile(path)
		if string(before) != string(after) {
			t.Fatal("New acknowledgement was overwritten")
		}
	}
}
