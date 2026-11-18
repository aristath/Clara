package conversations

import (
	"crypto/rand"
	"fmt"
	"math"
	"slices"

	"github.com/aristath/go-storage/jsonvalue"
)

type jobStore struct {
	queueGuard *Object
	files      *jobFiles
	completed  []any
}

func jobUUID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:]), nil
}
func (s *jobStore) callOutcomes(parent *Object) ([]any, error) {
	row, err := s.files.read(str(parent.Get("id")), "call-results.json")
	if err != nil {
		return nil, err
	}
	if row.Get("value") != nil {
		if _, ok := row.Get("value").([]any); !ok {
			return nil, jobStorage("Tool job child-call receipts unavailable; recovery will retry")
		}
	}
	calls := arr(row.Get("value"))
	// Retirement deliberately discards temporary child receipts. Their metadata
	// remains in the transcript, but no longer describes unfinished work.
	if truth(parent.Get("archived")) {
		return calls, nil
	}
	ids := make(map[string]bool, len(calls))
	for _, call := range calls {
		ids[str(obj(call).Get("id"))] = true
	}
	for _, expected := range arr(parent.Get("callOutcomeIds")) {
		if !ids[str(expected)] {
			return nil, jobStorage("Tool job child-call receipts unavailable; recovery will retry")
		}
	}
	return calls, nil
}
func jobFromCall(parent, call *Object) *Object {
	owner := obj(parent.Get("owner")).Copy()
	owner.Set("runId", call.Get("runId"))
	owner.Del("messageId")
	owner.Set("parentJobId", parent.Get("id"))
	for _, p := range [][2]string{{"sessionId", "sessionId"}, {"parentIteration", "iteration"}} {
		if call.Has(p[1]) {
			owner.Set(p[0], call.Get(p[1]))
		} else {
			owner.Del(p[0])
		}
	}
	return New("id", call.Get("id"), "callId", call.Get("callId"), "name", call.Get("name"), "args", call.Get("args"), "result", call.Get("result"), "status", call.Get("status"), "owner", owner, "resources", []any{}, "dependencies", []any{}, "external", []any{}, "createdAt", call.Get("at"), "updatedAt", call.Get("at"), "deliveredAt", call.Get("at"))
}
func (s *jobStore) completedCalls(parentID string) ([]any, error) {
	parents := []any{}
	if parentID != "" {
		parent, err := s.files.get(parentID)
		if err != nil {
			return nil, err
		}
		if parent != nil {
			parents = append(parents, parent)
		}
	} else {
		var err error
		parents, err = s.files.list([]any{"queued", "running", "pending"}, "", false)
		if err != nil {
			return nil, err
		}
	}
	jobs := []any{}
	for _, v := range parents {
		parent := obj(v)
		if len(arr(parent.Get("callOutcomeIds"))) == 0 {
			continue
		}
		calls, err := s.callOutcomes(parent)
		if err != nil {
			return nil, err
		}
		for _, v := range calls {
			jobs = append(jobs, jobFromCall(parent, obj(v)))
		}
	}
	return jobs, nil
}
func (s *jobStore) completedCall(id string) (*Object, error) {
	parents, err := s.files.list([]any{"queued", "running", "pending"}, "", false)
	if err != nil {
		return nil, err
	}
	for _, v := range parents {
		parent := obj(v)
		if !slices.Contains(arr(parent.Get("callOutcomeIds")), any(id)) {
			continue
		}
		calls, err := s.callOutcomes(parent)
		if err != nil {
			return nil, err
		}
		for _, v := range calls {
			if obj(v).Get("id") == id {
				return obj(clone(jobFromCall(parent, obj(v)))), nil
			}
		}
		return nil, nil
	}
	return nil, nil
}
func (s *jobStore) metadata(id string) (*Object, error) {
	row, err := s.files.get(id)
	if err != nil {
		return nil, err
	}
	if row != nil {
		return jobMetadata(row), nil
	}
	call, err := s.completedCall(id)
	if err != nil || call == nil {
		return nil, err
	}
	return call.Without("args", "result"), nil
}
func (s *jobStore) arguments(id string) (*Object, error) {
	row, err := s.files.read(id, "args.json")
	if err != nil {
		return nil, err
	}
	if row == nil {
		call, err := s.completedCall(id)
		return obj(call.Get("args")), err
	}
	if obj(row.Get("value")) == nil {
		return nil, jobStorage("Tool job arguments unavailable")
	}
	return obj(row.Get("value")), nil
}
func (s *jobStore) result(id string) (*Object, error) {
	meta, err := s.files.get(id)
	if err != nil {
		return nil, err
	}
	if meta == nil {
		call, err := s.completedCall(id)
		return obj(call.Get("result")), err
	}
	return s.storedResult(id, meta)
}
func (s *jobStore) storedResult(id string, meta *Object) (*Object, error) {
	if meta.Get("resultRevision") == nil {
		return nil, nil
	}
	row, err := s.files.read(id, "result.json")
	if err != nil {
		return nil, err
	}
	result := obj(row.Get("value"))
	_, ok := result.Get("ok").(bool)
	if !strictEqual(row.Get("revision"), meta.Get("resultRevision")) || result == nil || !ok || !isString(result.Get("text")) {
		return nil, jobStorage("Tool job result unavailable; recovery will retry")
	}
	return result, nil
}
func (s *jobStore) get(id string) (*Object, error) {
	row, err := s.files.get(id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		call, err := s.completedCall(id)
		if err != nil || call == nil {
			return nil, err
		}
		if obj(call.Get("args")) == nil {
			return nil, jobStorage("Tool job arguments unavailable; recovery will retry")
		}
		meta := call.Without("args", "result")
		meta.Set("args", call.Get("args"))
		meta.Set("result", obj(call.Get("result")))
		return meta, nil
	}
	meta := jobMetadata(row)
	args, err := s.arguments(id)
	if err != nil {
		return nil, err
	}
	if args == nil {
		return nil, jobStorage("Tool job arguments unavailable; recovery will retry")
	}
	result, err := s.storedResult(id, row)
	if err != nil {
		return nil, err
	}
	meta.Set("args", args)
	meta.Set("result", result)
	return meta, nil
}
func (s *jobStore) summary(id string) (*Object, error) {
	row, err := s.files.get(id)
	if err != nil {
		return nil, err
	}
	if row != nil {
		return obj(row.Get("summary")), nil
	}
	call, err := s.completedCall(id)
	if err != nil || call == nil {
		return nil, err
	}
	return JobSummary(obj(call.Get("args")), obj(call.Get("result"))), nil
}
func (s *jobStore) listMetadata(statuses any) ([]any, error) {
	rows, err := s.files.list(statuses, "", false)
	if err != nil {
		return nil, err
	}
	for i, row := range rows {
		rows[i] = jobMetadata(obj(row))
	}
	return rows, nil
}
func (s *jobStore) sessionJobs(session string) ([]any, error) {
	if err := s.files.requireInventory(session); err != nil {
		return nil, err
	}
	rows, err := s.files.list(nil, session, false)
	if err != nil {
		return nil, err
	}
	for i, row := range rows {
		rows[i] = jobMetadata(obj(row))
	}
	calls, err := s.completedCalls("")
	if err != nil {
		return nil, err
	}
	for _, v := range calls {
		call := obj(v)
		if obj(call.Get("owner")).Get("sessionId") == session {
			rows = append(rows, call.Without("args", "result"))
		}
	}
	return rows, nil
}
func (s *jobStore) assertNotAncestor(parent string, target any) error {
	seen := map[string]bool{}
	for parent != "" && !seen[parent] {
		ancestor, err := s.metadata(parent)
		if err != nil {
			return err
		}
		if ancestor == nil {
			return nil
		}
		if ancestor.Get("id") == target {
			return fmt.Errorf("A child job cannot wait for or cancel its own ancestor job")
		}
		seen[parent] = true
		parent = str(obj(ancestor.Get("owner")).Get("parentJobId"))
	}
	return nil
}
func (s *jobStore) create(input *Object) (*Object, error) {
	owner, args := obj(input.Get("owner")), obj(input.Get("args"))
	for _, dependency := range arr(input.Get("dependencies")) {
		if err := s.assertNotAncestor(str(owner.Get("parentJobId")), dependency); err != nil {
			return nil, err
		}
	}
	key := str(owner.Get("runId")) + ":" + str(input.Get("callId"))
	if err := s.files.requireInventory(str(owner.Get("sessionId"))); err != nil {
		return nil, err
	}
	var old *Object
	if id := s.files.calls[key]; id != "" {
		var err error
		old, err = s.files.get(id)
		if err != nil {
			return nil, err
		}
	}
	if old == nil && truth(owner.Get("parentJobId")) {
		calls, err := s.completedCalls(str(owner.Get("parentJobId")))
		if err != nil {
			return nil, err
		}
		for _, v := range calls {
			call := obj(v)
			if str(obj(call.Get("owner")).Get("runId"))+":"+str(call.Get("callId")) == key {
				old = call
				break
			}
		}
	}
	if old != nil {
		id := str(old.Get("id"))
		previous, err := s.arguments(id)
		if err != nil {
			return nil, err
		}
		if old.Get("name") != input.Get("name") || string(Encode(previous)) != string(Encode(args)) {
			return nil, fmt.Errorf("Tool-call ID reused for different arguments")
		}
		return s.get(id)
	}
	if err := deletionAdmission(s.queueGuard, s.files.chats, str(owner.Get("sessionId"))); err != nil {
		return nil, err
	}
	for _, v := range arr(input.Get("dependencies")) {
		dependency, err := s.metadata(str(v))
		if err != nil {
			return nil, err
		}
		if dependency == nil {
			return nil, fmt.Errorf("Unknown prerequisite job %s", str(v))
		}
	}
	id, err := jobUUID()
	if err != nil {
		return nil, err
	}
	order, err := s.files.reserve()
	if err != nil {
		return nil, err
	}
	now := s.files.now
	row := New("name", input.Get("name"), "callId", input.Get("callId"), "owner", owner, "resources", input.Get("resources"), "dependencies", input.Get("dependencies"), "cancelRequested", fallback(input.Get("cancelRequested"), false), "id", id, "revision", 0, "order", order, "callKey", key, "status", "queued", "external", []any{}, "resultRevision", nil, "createdAt", now, "updatedAt", now, "deliveredAt", nil, "summary", JobSummary(args, nil), "event", nil)
	if err = s.files.commit(row, New("args.json", args)); err != nil {
		return nil, err
	}
	return s.get(id)
}
func (s *jobStore) change(id string, update func(*Object) bool, writes *Object) (bool, error) {
	row, err := s.files.get(id)
	if err != nil || row == nil {
		return false, err
	}
	if !update(row) {
		return false, nil
	}
	row.Set("revision", num(row.Get("revision"))+1)
	if err = s.files.commit(row, writes); err != nil {
		return false, err
	}
	return true, nil
}
func (s *jobStore) resultChange(id string, result *Object, update func(*Object) bool) (bool, error) {
	return s.change(id, func(row *Object) bool {
		if !update(row) {
			return false
		}
		row.Set("resultRevision", num(row.Get("revision"))+1)
		previous := obj(row.Get("summary"))
		summary := previous.Copy().Merge(JobSummary(New(), result))
		for _, key := range []string{"argumentsPreview", "filename", "path"} {
			summary.Set(key, previous.Get(key))
		}
		row.Set("summary", summary)
		row.Set("updatedAt", s.files.now)
		return true
	}, New("result.json", result))
}
func (s *jobStore) newEvent(row *Object, kind string) (*Object, error) {
	id, err := s.files.reserve()
	if err != nil {
		return nil, err
	}
	return New("id", id, "jobId", row.Get("id"), "sessionId", obj(row.Get("owner")).Get("sessionId"), "runId", nil, "kind", kind, "status", "queued", "createdAt", s.files.now, "attempts", 0, "nextAttemptAt", 0), nil
}
func (s *jobStore) finish(id, status string, result *Object) (*Object, error) {
	meta, err := s.metadata(id)
	if err != nil {
		return nil, err
	}
	if meta == nil {
		return nil, fmt.Errorf("Tool job not found")
	}
	var event *Object
	owner := obj(meta.Get("owner"))
	notifyFailure := !jobTerminal(meta) && truth(owner.Get("sessionId")) && !truth(owner.Get("parentJobId")) && (status == "failed" || status == "unknown")
	if notifyFailure && truth(meta.Get("cancelRequested")) {
		chat, err := s.files.chat(str(owner.Get("sessionId")))
		if err != nil {
			return nil, err
		}
		// An ordinary cancellation may race with a genuine provider failure.
		// Suppress its continuation only when the owning context was removed.
		if chat != nil {
			notifyFailure = !(truth(obj(obj(chat.Get("metadata")).Get("meta")).Get("deleted")) || actionMessageMissing(chat, meta) ||
				!truth(owner.Get("messageId")) && obj(obj(chat.Get("metadata")).Get("meta")).Has("history_queue_cutoff") && chatRunMessage(chat, "run:"+str(owner.Get("runId"))) == nil)
		}
	}
	if notifyFailure {
		row, err := s.files.get(id)
		if err != nil {
			return nil, err
		}
		if row.Get("event") == nil {
			event, err = s.newEvent(row, "failure")
			if err != nil {
				return nil, err
			}
		}
	}
	_, err = s.resultChange(id, result, func(row *Object) bool {
		if jobTerminal(row) {
			return false
		}
		row.Set("status", status)
		if event != nil {
			row.Set("event", event)
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	completed, err := s.get(id)
	if err != nil {
		return nil, err
	}
	s.completed = append(s.completed, clone(completed))
	return completed, nil
}
func (s *jobStore) hasConversation(session string) (bool, error) {
	chat, err := s.files.chat(session)
	return chat != nil && !truth(obj(obj(chat.Get("metadata")).Get("meta")).Get("deleted")), err
}
func (s *jobStore) transferContinuation(source *Object) error {
	event := obj(source.Get("event"))
	id := "notice-" + jsonvalue.String(event.Get("id"))
	old, err := s.files.get(id)
	if err != nil {
		return err
	}
	if old != nil {
		return nil
	}
	args := New("origin_job_id", source.Get("id"), "tool", source.Get("name"), "status", source.Get("status"), "message", obj(source.Get("summary")).Get("outcomePreview"))
	sourceOwner := obj(source.Get("owner"))
	owner := New()
	for _, key := range []string{"userId", "sessionId", "runId", "workspace", "messageId", "continuation", "profile"} {
		if sourceOwner.Has(key) {
			owner.Set(key, sourceOwner.Get(key))
		}
	}
	order, err := s.files.reserve()
	if err != nil {
		return err
	}
	row := New("id", id, "callId", id, "callKey", "notice:"+str(source.Get("id")), "name", completionNotice, "owner", owner, "resources", []any{}, "dependencies", []any{}, "status", "pending", "external", []any{}, "revision", 0, "order", order, "createdAt", event.Get("createdAt"), "updatedAt", s.files.now, "deliveredAt", nil, "resultRevision", nil, "summary", JobSummary(args, nil), "event", event.Copy().Merge(New("jobId", id)))
	return s.files.commit(row, New("args.json", args))
}
func (s *jobStore) removeFinished(id string) error {
	row, err := s.files.get(id)
	if err != nil || row == nil {
		return err
	}
	if !jobTerminal(row) || row.Get("deliveredAt") == nil {
		return nil
	}
	owner, event := obj(row.Get("owner")), obj(row.Get("event"))
	if event != nil && event.Get("status") != "done" && truth(owner.Get("sessionId")) {
		exists, err := s.hasConversation(str(owner.Get("sessionId")))
		if err != nil {
			return err
		}
		if exists {
			if err = s.transferContinuation(row); err != nil {
				return err
			}
		}
	}
	unfinished, err := s.files.list([]any{"queued", "running", "pending"}, "", false)
	if err != nil {
		return err
	}
	for _, v := range unfinished {
		if obj(obj(v).Get("owner")).Get("parentJobId") == id {
			return nil
		}
	}
	var parent *Object
	if truth(owner.Get("parentJobId")) {
		parent, err = s.files.get(str(owner.Get("parentJobId")))
		if err != nil {
			return err
		}
	}
	if parent != nil && !jobTerminal(parent) {
		job, err := s.get(id)
		if err != nil {
			return err
		}
		calls, err := s.callOutcomes(parent)
		if err != nil {
			return err
		}
		calls = slices.DeleteFunc(calls, func(v any) bool { return obj(v).Get("callId") == job.Get("callId") })
		call := New("id", job.Get("id"), "callId", job.Get("callId"), "name", job.Get("name"), "runId", owner.Get("runId"))
		if owner.Has("sessionId") {
			call.Set("sessionId", owner.Get("sessionId"))
		}
		if owner.Has("parentIteration") {
			call.Set("iteration", owner.Get("parentIteration"))
		}
		call.Set("args", job.Get("args"))
		call.Set("result", job.Get("result"))
		call.Set("status", job.Get("status"))
		call.Set("at", job.Get("updatedAt"))
		calls = append(calls, call)
		if err = s.saveCheckpoint(str(parent.Get("id")), New("call-results.json", calls)); err != nil {
			return err
		}
	}
	for _, v := range unfinished {
		dependent := obj(v)
		if !slices.Contains(arr(dependent.Get("dependencies")), any(id)) {
			continue
		}
		if row.Get("status") == "succeeded" {
			_, err = s.change(str(dependent.Get("id")), func(next *Object) bool {
				next.Set("dependencies", slices.DeleteFunc(arr(next.Get("dependencies")), func(v any) bool { return v == id }))
				return true
			}, nil)
		} else {
			_, err = s.finish(str(dependent.Get("id")), "failed", New("ok", false, "text", "A prerequisite tool job did not succeed; this action was not executed."))
		}
		if err != nil {
			return err
		}
	}
	if err = s.files.removeCompleted(id); err != nil {
		return err
	}
	if parent != nil && jobTerminal(parent) {
		return s.removeFinished(str(parent.Get("id")))
	}
	return nil
}
func (s *jobStore) completeContinuation(id string) error {
	row, err := s.files.get(id)
	if err != nil {
		return err
	}
	if row.Get("name") != completionNotice {
		return nil
	}
	_, err = s.change(id, func(row *Object) bool {
		row.Set("status", "succeeded")
		row.Set("deliveredAt", s.files.now)
		return true
	}, nil)
	if err != nil {
		return err
	}
	return s.files.removeCompleted(id)
}
func (s *jobStore) pruneFinished() error {
	rows, err := s.files.list(nil, "", false)
	if err != nil {
		return err
	}
	for _, v := range rows {
		row := obj(v)
		id := str(row.Get("id"))
		if row.Get("name") == completionNotice && obj(row.Get("event")).Get("status") == "done" {
			err = s.completeContinuation(id)
		} else if jobTerminal(row) && row.Get("deliveredAt") != nil {
			err = s.removeFinished(id)
		}
		if err != nil {
			return err
		}
	}
	return nil
}
func (s *jobStore) eventJobs() ([]any, error) {
	rows, err := s.files.list(nil, "", false)
	if err != nil {
		return nil, err
	}
	rows = slices.DeleteFunc(rows, func(v any) bool {
		event := obj(obj(v).Get("event"))
		return event == nil || event.Get("status") == "done"
	})
	slices.SortStableFunc(rows, func(a, b any) int {
		return cmpJobNumber(num(obj(obj(a).Get("event")).Get("id")), num(obj(obj(b).Get("event")).Get("id")))
	})
	return rows, nil
}
func cmpJobNumber(a, b float64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
func (s *jobStore) failures(session string) ([]any, error) {
	rows, err := s.eventJobs()
	if err != nil {
		return nil, err
	}
	events := []any{}
	for _, v := range rows {
		event := obj(obj(v).Get("event"))
		if event.Get("status") == "queued" && num(event.Get("nextAttemptAt")) <= s.files.now && (session == "" || event.Get("sessionId") == session) {
			events = append(events, New("id", event.Get("id"), "jobId", event.Get("jobId"), "sessionId", event.Get("sessionId"), "runId", event.Get("runId"), "kind", event.Get("kind")))
		}
	}
	return events, nil
}
func (s *jobStore) saveCheckpoint(id string, writes *Object) error {
	_, err := s.change(id, func(row *Object) bool {
		if calls, ok := writes.Get("call-results.json").([]any); ok {
			ids := []any{}
			for _, call := range calls {
				ids = append(ids, obj(call).Get("id"))
			}
			row.Set("callOutcomeIds", ids)
		}
		return true
	}, writes)
	return err
}
func (s *jobStore) updateEvents(method string, args []any) (any, error) {
	at := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	if method == "failures" {
		return s.failures(str(at(0)))
	}
	if method == "claimFailures" {
		events, err := s.failures(str(at(0)))
		if err != nil {
			return nil, err
		}
		claimed := []any{}
		for _, v := range events {
			event := obj(v)
			if at(2) != nil && !slices.Contains(arr(at(2)), event.Get("id")) {
				continue
			}
			changed, err := s.change(str(event.Get("jobId")), func(row *Object) bool {
				e := obj(row.Get("event"))
				if e.Get("status") != "queued" || e.Get("id") != event.Get("id") {
					return false
				}
				e.Set("status", "running")
				e.Set("runId", at(1))
				return true
			}, nil)
			if err != nil {
				return nil, err
			}
			if changed {
				claimed = append(claimed, event)
			}
		}
		return claimed, nil
	}
	rows, err := s.eventJobs()
	if err != nil {
		return nil, err
	}
	dismissed := false
	for _, v := range rows {
		row := obj(v)
		event := obj(row.Get("event"))
		id := str(row.Get("id"))
		if method == "hasUnfinishedEvents" {
			if event.Get("sessionId") == at(0) && event.Get("status") != "done" {
				return true, nil
			}
			continue
		}
		apply := false
		switch method {
		case "ackFailures":
			apply = slices.Contains(arr(at(0)), event.Get("id")) && event.Get("runId") == at(1)
		case "dismissFailure":
			apply = event.Get("id") == at(0) && event.Get("status") == "queued"
		case "recoverFailures":
			apply = event.Get("status") == "running"
		case "releaseFailures":
			apply = event.Get("status") == "running" && event.Get("runId") == at(0)
		}
		if !apply {
			continue
		}
		_, err = s.change(id, func(next *Object) bool {
			e := obj(next.Get("event"))
			if method == "ackFailures" || method == "dismissFailure" {
				e.Set("status", "done")
			} else {
				if method == "releaseFailures" {
					attempts := num(e.Get("attempts"))
					e.Set("nextAttemptAt", s.files.now+min(60000, 1000*math.Pow(2, min(attempts, 6))))
					e.Set("attempts", attempts+1)
				}
				e.Set("status", "queued")
				e.Set("runId", nil)
			}
			return true
		}, nil)
		if err != nil {
			return nil, err
		}
		if method == "ackFailures" || method == "dismissFailure" {
			if err = s.completeContinuation(id); err != nil {
				return nil, err
			}
		}
		if method == "dismissFailure" {
			dismissed = true
			break
		}
	}
	if method == "hasUnfinishedEvents" {
		return false, nil
	}
	if method == "ackFailures" || (method == "dismissFailure" && dismissed) {
		return nil, s.pruneFinished()
	}
	return nil, nil
}
