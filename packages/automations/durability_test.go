package automations

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	records "github.com/aristath/go-storage/records"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testRuleID = "11111111-1111-4111-8111-111111111111"

func request(t *testing.T, e *Engine, root, op string, fields ...any) any {
	t.Helper()
	q := newObject("directory", root, "calendarConfig", "../../data/calendar.json", "op", op).Merge(newObject(fields...))
	v, err := e.Run(q)
	if err != nil {
		t.Fatalf("%s: %v", op, err)
	}
	return v
}
func seed(t *testing.T, e *Engine, root string) *Object {
	return obj(request(t, e, root, "ruleCreate", "input", newObject("id", testRuleID, "name", "Observe", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "record"), "authority", "observation"), "now", 1000))
}

func TestEstablishedStorageCannotDisappearIntoAnEmptySnapshot(t *testing.T) {
	for _, missing := range []string{"root", "guard", "collection", "record"} {
		t.Run(missing, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "automations")
			e := NewEngine()
			defer e.Close()
			seed(t, e, root)
			request(t, e, root, "ruleList")
			path := root
			switch missing {
			case "guard":
				path = filepath.Join(root, "initialized")
			case "collection":
				path = filepath.Join(root, "rules")
			case "record":
				path = filepath.Join(root, relativeRecord("rules", testRuleID))
			}
			backup := path + "-unavailable"
			if err := os.Rename(path, backup); err != nil {
				t.Fatal(err)
			}
			restored := false
			defer func() {
				if !restored {
					_ = os.Rename(backup, path)
				}
			}()
			if value, err := e.Run(newObject("directory", root, "op", "ruleList")); err == nil {
				t.Fatalf("Unavailable %s became a snapshot: %v", missing, value)
			}
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("Read recreated unavailable storage: %v", err)
			}
			if err := os.Rename(backup, path); err != nil {
				t.Fatal(err)
			}
			restored = true
			rows := arr(request(t, e, root, "ruleList"))
			if len(rows) != 1 || obj(rows[0]).Get("id") != testRuleID {
				t.Fatalf("Restored rule was lost: %v", rows)
			}
		})
	}
	t.Run("cached empty collection", func(t *testing.T) {
		root := t.TempDir()
		e := NewEngine()
		defer e.Close()
		request(t, e, root, "ruleList")
		path := filepath.Join(root, "rules")
		if err := os.Rename(path, path+"-unavailable"); err != nil {
			t.Fatal(err)
		}
		defer os.Rename(path+"-unavailable", path)
		if value, err := e.Run(newObject("directory", root, "op", "ruleList")); err == nil {
			t.Fatalf("Unavailable empty collection was accepted: %v", value)
		}
	})
}

func TestReplacementOwnerDoesNotInitializeMissingEstablishedStorage(t *testing.T) {
	root := filepath.Join(t.TempDir(), "automations")
	e := NewEngine()
	seed(t, e, root)
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	next := NewEngine()
	defer next.Close()
	if _, err := next.Run(newObject("directory", root, "established", true, "op", "filesEnsure")); err == nil {
		t.Fatal("Missing established storage was initialized")
	}
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Unavailable root was recreated: %v", err)
	}
	if err := os.Rename(root+"-offline", root); err != nil {
		t.Fatal(err)
	}
	value, err := next.Run(newObject("directory", root, "established", true, "op", "ruleGet", "id", testRuleID))
	if err != nil || obj(value).Get("id") != testRuleID {
		t.Fatalf("Established storage did not recover: %v %v", value, err)
	}
}

func TestDamagedRuleInventoryDefersEvaluationAndRecovers(t *testing.T) {
	root := t.TempDir()
	previous := NewEngine()
	seed(t, previous, root)
	if err := previous.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, relativeRecord("rules", testRuleID), "meta.json")
	intact, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte("unreadable metadata"), 0600); err != nil {
		t.Fatal(err)
	}
	e := NewEngine()
	defer e.Close()
	event := newObject("id", "retained", "kind", "clara", "occurredAt", 1000, "payload", newObject("eventType", "chat.finished"))
	for _, q := range []*Object{
		newObject("op", "evaluationPlan", "event", event),
		newObject("op", "evaluationPlan", "event", event.Copy().Merge(newObject("targetRuleId", testRuleID))),
		newObject("op", "activityConsumer", "eventType", "chat.finished"),
	} {
		if value, err := e.Run(q.Copy().Merge(newObject("directory", root))); err == nil {
			t.Fatalf("Unreadable rules became a successful empty result: %v", value)
		}
	}
	plan := obj(request(t, e, root, "schedule", "now", 1000))
	if len(arr(plan.Get("warnings"))) != 1 || plan.Get("nextEpochMs") != float64(4000) {
		t.Fatalf("Incomplete schedule did not request recovery: %v", plan)
	}
	if err := os.WriteFile(path, intact, 0600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		value, err := e.Run(newObject("directory", root, "op", "evaluationPlan", "event", event))
		if err == nil {
			if len(arr(obj(value).Get("rules"))) != 1 {
				t.Fatalf("Recovered rule was lost: %v", value)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Inventory did not recover automatically: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestPruneSkipsUnreadableRulesForOpenRuns(t *testing.T) {
	for _, missing := range []bool{false, true} {
		name := "damaged payload"
		if missing {
			name = "missing payload"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			e := NewEngine()
			defer e.Close()
			seed(t, e, root)
			now := float64(200 * 86400000)
			expired := obj(obj(request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", "expired", "payload", newObject(), "now", 2000)).Get("run"))
			recent := obj(obj(request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", "recent", "payload", newObject(), "now", now)).Get("run"))
			const pendingID = "22222222-2222-4222-8222-222222222222"
			request(t, e, root, "ruleCreate", "input", newObject("id", pendingID, "name", "Awaiting review", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "notify", "title", "Review", "body", "Pending action"), "authority", "confirmation"), "now", 1000)
			open := obj(obj(request(t, e, root, "runBegin", "ruleId", pendingID, "eventId", "open", "payload", newObject(), "now", now)).Get("run"))
			body := filepath.Join(root, relativeRecord("rules", pendingID), "body.json")
			var err error
			if missing {
				err = os.Remove(body)
			} else {
				err = os.WriteFile(body, []byte("damaged rule payload"), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if count := request(t, e, root, "runPrune", "now", now); count != float64(1) {
				t.Fatalf("want one expired run pruned, got %v", count)
			}
			if obj(request(t, e, root, "runGet", "id", expired.Get("id"))) != nil {
				t.Fatal("expired history remains")
			}
			for _, run := range []*Object{recent, open} {
				stored := request(t, e, root, "runGet", "id", run.Get("id"))
				got, _ := canonical(stored)
				want, _ := canonical(run)
				if got != want {
					t.Fatal("cleanup changed a retained run")
				}
			}
			admissionID := string(j.Encode([]any{open.Get("id"), "admission"}))
			if obj(request(t, e, root, "filesRead", "kind", "effects", "id", admissionID)) == nil {
				t.Fatal("cleanup discarded pending execution recovery")
			}
		})
	}
}

func TestPruneRemovesOnlyExpiredRunsAndTheirEffects(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	now := float64(200 * 86400000)
	runs := []*Object{}
	for i, at := range []float64{2000, 3000, now} {
		run := obj(obj(request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", string(rune('a'+i)), "payload", newObject(), "now", at)).Get("run"))
		runs = append(runs, run)
		for _, kind := range []string{"core-action", "review-notification"} {
			request(t, e, root, "effectBegin", "runId", run.Get("id"), "kind", kind, "now", at)
		}
	}
	request(t, e, root, "filesPut", "kind", "effects", "id", "unrelated", "value", newObject("state", "returned"))
	if count := request(t, e, root, "runPrune", "now", now); count != float64(2) {
		t.Fatalf("want two expired runs pruned, got %v", count)
	}
	for i, run := range runs {
		stored := obj(request(t, e, root, "runGet", "id", run.Get("id")))
		if (stored != nil) != (i == 2) {
			t.Fatalf("wrong retention for run %d", i)
		}
		for _, kind := range []string{"core-action", "review-notification"} {
			id := string(j.Encode([]any{run.Get("id"), kind}))
			effect := obj(request(t, e, root, "filesRead", "kind", "effects", "id", id))
			if (effect != nil) != (i == 2) {
				t.Fatalf("wrong effect retention for run %d: %s", i, kind)
			}
		}
	}
	if len(arr(request(t, e, root, "filesMetadata", "kind", "effects"))) != 3 {
		t.Fatal("cleanup changed unrelated effects")
	}
	if count := request(t, e, root, "runPrune", "now", now); count != float64(0) {
		t.Fatalf("repeated pruning changed retained work: %v", count)
	}
}

func TestDamagedEventBackoffIsIsolatedAndResetsOnReopen(t *testing.T) {
	one, two := t.TempDir(), t.TempDir()
	e := NewEngine()
	defer e.Close()
	for _, root := range []string{one, two} {
		request(t, e, root, "eventEnqueue", "event", newObject("id", "same-event", "kind", "clara", "occurredAt", 1000, "payload", newObject("eventType", "chat.finished")), "createdAt", 1000)
	}
	path := filepath.Join(one, relativeRecord("events", "same-event"), "body.json")
	intact, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, reopen := range []bool{false, true} {
		if err := os.WriteFile(path, []byte("damaged event"), 0600); err != nil {
			t.Fatal(err)
		}
		if len(arr(request(t, e, one, "eventPending", "now", 1000))) != 0 {
			t.Fatal("damaged event was exposed")
		}
		if request(t, e, one, "eventNext") != float64(4000) || request(t, e, two, "eventNext") != float64(1000) {
			t.Fatal("payload backoff crossed store boundaries")
		}
		if len(arr(request(t, e, two, "eventPending", "now", 1000))) != 1 {
			t.Fatal("healthy event was blocked")
		}
		if err := os.WriteFile(path, intact, 0600); err != nil {
			t.Fatal(err)
		}
		at := 4000
		if reopen {
			request(t, e, one, "close")
			at = 1000
		} else if len(arr(request(t, e, one, "eventPending", "now", 3999))) != 0 {
			t.Fatal("payload retry ignored its backoff")
		}
		if len(arr(request(t, e, one, "eventPending", "now", at))) != 1 || request(t, e, one, "eventNext") != float64(1000) {
			t.Fatal("repaired event did not recover")
		}
	}
}

func TestInterruptedAdmissionRecoversAsOneRun(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	original := recordWrite
	defer func() { recordWrite = original }()
	fail := true
	recordWrite = func(path string, record *Object) error {
		if fail && strings.Contains(path, "/rules/") && num(record.Get("revision")) > 1 {
			return errors.New("disk unavailable")
		}
		return original(path, record)
	}
	_, err := e.Run(newObject("directory", root, "op", "runBegin", "ruleId", testRuleID, "eventId", "one", "payload", newObject("text", "preserved"), "now", 2000))
	var pending *storageFailure
	const message = "Automation save is pending; recovery will retry"
	if !errors.As(err, &pending) || err.Error() != message {
		t.Fatalf("want retained save, got %v", err)
	}
	decoded, decodeErr := j.Decode(e.reply(nil, err, nil))
	if decodeErr != nil {
		t.Fatal(decodeErr)
	}
	failure := obj(obj(obj(decoded).Get("value")).Get("error"))
	if failure.Get("code") != "automation_storage" || failure.Get("message") != message || string(j.Encode(failure.Get("causes"))) != string(j.Encode([]any{message, "disk unavailable"})) {
		t.Fatalf("pending-save error contract changed: %s", j.Encode(failure))
	}
	if _, err = e.Run(newObject("directory", root, "op", "ruleGet", "id", testRuleID)); err == nil {
		t.Fatal("unfinished record was exposed")
	}
	fail = false
	e.Close()
	reopened := NewEngine()
	defer reopened.Close()
	result := obj(request(t, reopened, root, "runBegin", "ruleId", testRuleID, "eventId", "one", "payload", newObject(), "now", 2100))
	if result.Get("duplicate") != true || obj(obj(result.Get("run")).Get("triggerPayload")).Get("text") != "preserved" {
		t.Fatalf("lost admission: %s", j.Encode(result))
	}
	if obj(request(t, reopened, root, "ruleGet", "id", testRuleID)).Get("lastFiredAt") != float64(2000) {
		t.Fatal("cooldown lost")
	}
	if len(arr(request(t, reopened, root, "runList", "ruleId", testRuleID))) != 1 {
		t.Fatal("duplicate run")
	}
}
func TestPreparedPublicationSurvivesWorkerRestartAndLostReply(t *testing.T) {
	for _, afterCommit := range []bool{false, true} {
		name := "before commit"
		if afterCommit {
			name = "lost reply"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			e := NewEngine()
			seed(t, e, root)
			request(t, e, root, "filesBegin")
			result := request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", "once", "payload", newObject("answer", 42), "now", 2000)
			prepared := obj(request(t, e, root, "filesPrepare"))
			if prepared == nil {
				t.Fatal("missing prepared publication")
			}
			if afterCommit {
				request(t, e, root, "filesCommitPrepared", "prepared", prepared)
			}
			e.Close()
			next := NewEngine()
			defer next.Close()
			request(t, next, root, "filesCommitPrepared", "prepared", prepared)
			request(t, next, root, "filesCommitPrepared", "prepared", prepared)
			stored := request(t, next, root, "findRun", "ruleId", testRuleID, "eventId", "once")
			left, _ := canonical(stored)
			right, _ := canonical(obj(result).Get("run"))
			if left != right {
				t.Fatalf("result changed after retry: %s vs %s", j.Encode(stored), j.Encode(result))
			}
			if len(arr(request(t, next, root, "runList", "ruleId", testRuleID))) != 1 {
				t.Fatal("admitted twice")
			}
		})
	}
}
func TestReturnedEffectSurvivesPublicationFailure(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	request(t, e, root, "effectBegin", "runId", "run", "kind", "core-action", "now", 1000)
	request(t, e, root, "filesBegin")
	request(t, e, root, "effectReturn", "runId", "run", "kind", "core-action", "value", 42, "startedAt", 1000)
	prepared := obj(request(t, e, root, "filesPrepare"))
	original := recordWrite
	defer func() { recordWrite = original }()
	recordWrite = func(path string, record *Object) error {
		if strings.Contains(path, "/effects/") {
			return errors.New("disk unavailable")
		}
		return original(path, record)
	}
	_, err := e.Run(newObject("directory", root, "op", "filesCommitPrepared", "prepared", prepared))
	if err == nil {
		t.Fatal("failure hidden")
	}
	recordWrite = original
	e.Close()
	next := NewEngine()
	defer next.Close()
	request(t, next, root, "filesCommitPrepared", "prepared", prepared)
	receipt := obj(request(t, next, root, "effectBegin", "runId", "run", "kind", "core-action", "now", 2000))
	if receipt.Get("returned") != true || receipt.Get("value") != float64(42) {
		t.Fatalf("returned result lost: %s", j.Encode(receipt))
	}
}
func TestDamagedRecordIsIsolatedAndPrivacyDeleteErasesBody(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	id := "unsafe/../id"
	request(t, e, root, "filesPut", "kind", "events", "id", id, "value", newObject("event", newObject("text", "private"), "deliveredAt", nil), "separate", []any{"event"})
	body := filepath.Join(root, relativeRecord("events", id), "body.json")
	if err := os.WriteFile(body, []byte("damaged private bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Run(newObject("directory", root, "op", "filesRead", "kind", "events", "id", id)); err == nil {
		t.Fatal("damaged data admitted")
	}
	request(t, e, root, "filesRemove", "kind", "events", "id", id)
	data, err := os.ReadFile(body)
	if err != nil || strings.Contains(string(data), "private") {
		t.Fatalf("body not erased: %s %v", data, err)
	}
}
func TestActivePollingDoesNotReadHistoricalBodies(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	for i := 0; i < 8; i++ {
		request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", string(rune('a'+i)), "payload", newObject("large", strings.Repeat("x", 16000)), "now", 2000+i)
	}
	rows := arr(request(t, e, root, "runList", "ruleId", testRuleID))
	for _, value := range rows {
		row := obj(value)
		if err := os.WriteFile(filepath.Join(root, relativeRecord("runs", text(row.Get("id"))), "body.json"), []byte("unavailable"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if len(arr(request(t, e, root, "runOpen"))) != 0 {
		t.Fatal("completed history polled")
	}
	request(t, e, root, "eventEnqueue", "event", newObject("id", "active", "kind", "clara", "occurredAt", 4000, "payload", newObject("eventType", "chat.finished")), "createdAt", 4000)
	if len(arr(request(t, e, root, "eventPending", "now", 4000))) != 1 {
		t.Fatal("healthy event blocked by historical body")
	}
}
func TestValidJournalRepairsDamagedHigherRevision(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	request(t, e, root, "filesBegin")
	request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", "repair", "payload", newObject(), "now", 2000)
	prepared := obj(request(t, e, root, "filesPrepare"))
	path := filepath.Join(root, relativeRecord("rules", testRuleID), "meta.json")
	bad := records.Envelope(newObject("id", testRuleID), 9999)
	bad.Set("checksum", "wrong")
	if err := os.WriteFile(path, j.Encode(bad), 0600); err != nil {
		t.Fatal(err)
	}
	request(t, e, root, "filesCommitPrepared", "prepared", prepared)
	rule := obj(request(t, e, root, "ruleGet", "id", testRuleID))
	if rule.Get("name") != "Observe" || rule.Get("lastFiredAt") != float64(2000) {
		t.Fatal("valid journal discarded")
	}
}
func TestRetainedUnpublishedAdmissionGuardsFreshOwner(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	seed(t, e, root)
	request(t, e, root, "filesBegin")
	first := request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", "once", "payload", newObject("source", "first"), "now", 2000)
	prepared := obj(request(t, e, root, "filesPrepare"))
	e.Close()
	next := NewEngine()
	defer next.Close()
	_, err := next.Run(newObject("directory", root, "op", "runBegin", "retained", []any{prepared}, "ruleId", testRuleID, "eventId", "once", "payload", newObject("source", "second"), "now", 2100))
	var storage *storageFailure
	if !errors.As(err, &storage) {
		t.Fatalf("new admission bypassed retained intent: %v", err)
	}
	request(t, next, root, "filesCommitPrepared", "prepared", prepared)
	second := obj(request(t, next, root, "runBegin", "ruleId", testRuleID, "eventId", "once", "payload", newObject(), "now", 2200))
	if second.Get("duplicate") != true || obj(second.Get("run")).Get("id") != obj(obj(first).Get("run")).Get("id") {
		t.Fatal("retained admission duplicated")
	}
	request(t, next, root, "filesMetadata", "kind", "runs", "retained", []any{prepared})
	if len(next.stores[root+"\x00"].pending) != 0 {
		t.Fatal("acknowledged publication readopted")
	}
}
func TestRetainedCommitCannotBypassLiveWriter(t *testing.T) {
	root := t.TempDir()
	owner := NewEngine()
	defer owner.Close()
	seed(t, owner, root)
	other := NewEngine()
	defer other.Close()
	_, err := other.Run(newObject("directory", root, "op", "filesCommitPrepared", "prepared", newObject("name", "one.json", "operation", newObject("revision", 1, "writes", newObject()))))
	if err == nil || !strings.Contains(err.Error(), "live writer") {
		t.Fatalf("writer was bypassed: %v", err)
	}
}
func TestFailedWriterReleaseCanBeRetried(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	seed(t, e, root)
	path := filepath.Join(root, "writer.json")
	owner, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(path, "busy"), []byte("busy"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err = e.Run(newObject("directory", root, "op", "close"))
	if err == nil {
		t.Fatal("release failure hidden")
	}
	if e.stores[root+"\x00"] == nil || !e.stores[root+"\x00"].owned {
		t.Fatal("live owner forgotten after failed close")
	}
	if err = os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, owner, 0600); err != nil {
		t.Fatal(err)
	}
	request(t, e, root, "close")
	if exists(path) {
		t.Fatal("retry did not release writer")
	}
	next := NewEngine()
	defer next.Close()
	request(t, next, root, "ruleGet", "id", testRuleID)
}
func TestRetainedConflictKeepsUnrelatedReadsAvailable(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	seed(t, e, root)
	otherID := "22222222-2222-4222-8222-222222222222"
	request(t, e, root, "ruleCreate", "input", newObject("id", otherID, "name", "Healthy", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "record"), "authority", "observation"), "now", 1000)
	request(t, e, root, "filesBegin")
	request(t, e, root, "ruleUpdate", "id", testRuleID, "patch", newObject("name", "Intended"), "expectedRevision", 1, "now", 2000)
	prepared := obj(request(t, e, root, "filesPrepare"))
	op, _ := parseOperation(prepared.Get("operation"))
	for _, path := range op.writes.Keys() {
		record := obj(op.writes.Get(path))
		if strings.HasSuffix(path, "meta.json") {
			value := obj(record.Get("value")).Copy()
			value.Set("name", "Conflicting")
			record = records.Envelope(value, op.revision)
		}
		if err := records.Write(filepath.Join(root, path), record); err != nil {
			t.Fatal(err)
		}
	}
	e.Close()
	next := NewEngine()
	defer next.Close()
	healthy := obj(request(t, next, root, "ruleGet", "id", otherID, "retained", []any{prepared}))
	if healthy.Get("name") != "Healthy" {
		t.Fatal("healthy record hidden")
	}
	if _, err := next.Run(newObject("directory", root, "op", "ruleGet", "id", testRuleID, "retained", []any{prepared})); err == nil {
		t.Fatal("conflicted record exposed")
	}
}
func TestInvalidInitializationGuardIsNotRead(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	seed(t, e, root)
	e.Close()
	path := filepath.Join(root, "initialized")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	next := NewEngine()
	defer next.Close()
	_, err := next.Run(newObject("directory", root, "op", "filesEnsure"))
	if err == nil || !strings.Contains(err.Error(), "initialization guard") {
		t.Fatalf("invalid guard admitted: %v", err)
	}
}

// The former TS files adapter asserted pagination independently of the captured
// CRUD trace: creation-time ties must stay stable after the owner is reopened.
func TestPredecessorCreationTimeTiesKeepStablePaginationAcrossReopening(t *testing.T) {
	root := t.TempDir()
	e := NewEngine()
	seed(t, e, root)
	for i := 0; i < 4; i++ {
		request(t, e, root, "runBegin", "ruleId", testRuleID, "eventId", string(rune('a'+i)), "payload", newObject(), "now", 2000)
	}
	all := arr(request(t, e, root, "runList", "ruleId", testRuleID))
	if len(all) != 4 {
		t.Fatal("history lost admissions", all)
	}
	page := request(t, e, root, "runList", "ruleId", testRuleID, "limit", 2, "afterId", obj(all[0]).Get("id"))
	if !j.DeepEqual(page, all[1:3]) {
		t.Fatal("cursor pagination changed", page, all)
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	next := NewEngine()
	t.Cleanup(func() { _ = next.Close() })
	if reopened := request(t, next, root, "runList", "ruleId", testRuleID); !j.DeepEqual(reopened, all) {
		t.Fatal("reopening reordered history", reopened, all)
	}
}
