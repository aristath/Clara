package domains

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) runtimeRead(ctx context.Context, user, method string, args ...any) (any, error) {
	return h.callback(ctx, "playbookRuntime", user, j.New("method", method, "args", args))
}

// Admissions use the same retained native continuation as execution records.
// The existing caller watcher resumes an accepted write after Core replacement.
func (h *Handler) playbookApplication(ctx context.Context, input *j.Object) *j.Object {
	if input.Get("public") != true && input.Get("command") != "cancel" {
		h.executionAdmission.RLock()
		defer h.executionAdmission.RUnlock()
	}
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if err := h.restoreObservations(ctx); err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	x, err := h.chatExecutionOwner(ctx, user, input)
	if err != nil {
		return executionFailure(input, err)
	}
	id := stringValue(input.Get("callId"))
	if id == "" {
		return j.New("error", "Playbook application request identity is required")
	}
	value, err := h.callback(ctx, "domainObservations", user, j.New("lookupCall", id))
	if err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	frame := input.Copy()
	accepted := false
	for _, value := range values(objectValue(value).Get("active")) {
		previous := objectValue(value)
		if previous.Get("callId") == id {
			if previous.Get("domain") != "playbook-application" || previous.Get("user") != user || previous.Get("command") != input.Get("command") || !j.DeepEqual(previous.Get("request"), input.Get("request")) {
				return j.New("status", 409, "error", "Playbook admission belongs to its original request")
			}
			frame = previous
			accepted = true
			break
		}
	}
	if completed := objectValue(frame.Get("completed")); completed != nil {
		return objectValue(j.Clone(completed))
	}
	if h.executionDraining.Load() && input.Get("public") == true && !accepted && (input.Get("command") == "start" || input.Get("command") == "enqueue") {
		return j.New("status", 503, "error", "Playbook admission is paused while accepted work drains")
	}
	if h.executionDraining.Load() && !accepted && input.Get("command") != "cancel" {
		h.playbookQueueMu.Lock()
		q := h.playbookQueue
		h.playbookQueueMu.Unlock()
		if q != nil && q.work.Err() != nil {
			return j.New("status", 503, "error", "Playbook admission is paused after accepted work drained")
		}
	}
	frame.Set("user", user)
	frame.Set("native", true)
	frame.Set("executionHost", x.node)
	if pending, _ := ctx.Value(advancingWriteKey{}).(*pendingWrite); pending != nil {
		frame.Set("consumer", pending.consumer)
	}
	if consumer, ok := ctx.Value(consumerKey{}).(string); ok && consumer != "" {
		frame.Set("consumer", consumer)
	}
	p := &playbookPump{x: x, user: user, frame: frame}
	complete := func(reply *j.Object) *j.Object {
		if frame.Get("command") == "cancel" {
			if err := h.forgetPublicWrite(ctx, user, id); err != nil {
				return executionFailure(frame, conversations.JobStorageUnavailable(err.Error()))
			}
			return reply
		}
		frame.Set("completed", reply)
		if err := p.retain(); err != nil {
			return executionFailure(frame, err)
		}
		return reply
	}
	request := objectValue(frame.Get("request"))
	if frame.Get("command") != "start" && frame.Get("command") != "enqueue" && frame.Get("command") != "cancel" {
		return j.New("error", "Unknown playbook application operation")
	}
	if frame.Get("command") == "cancel" {
		result, err := h.cancelManualExecution(ctx, p, request)
		if err != nil {
			return executionFailure(frame, err)
		}
		return complete(j.New("result", j.New("cancelled", result)))
	}
	if !frame.Has("prepared") {
		prepared, err := h.preparePlaybookAdmission(user, stringValue(frame.Get("command")), request)
		var problem failure
		if errors.As(err, &problem) {
			return j.New("status", problem.status, "error", problem.message)
		}
		if err != nil {
			return executionFailure(frame, conversations.JobStorageUnavailable(err.Error()))
		}
		frame.Merge(j.New("prepared", prepared, "runId", objectValue(prepared.Get("run")).Get("id")))
		if err := h.rememberObservations(ctx); err != nil {
			return executionFailure(frame, conversations.JobStorageUnavailable(err.Error()))
		}
		if err := p.retain(); err != nil {
			return executionFailure(frame, err)
		}
	}
	prepared := objectValue(frame.Get("prepared"))
	method := "enqueueWorkItem"
	argument := prepared.Get("run")
	if frame.Get("command") == "start" {
		method, argument = "admitManualExecution", prepared
		run := objectValue(prepared.Get("run"))
		// Do not replace a live replay when attaching to an accepted run.
		if existing, err := h.runtimeRead(ctx, user, "getPlaybookRun", run.Get("id")); err != nil {
			return executionFailure(frame, conversations.JobStorageUnavailable(err.Error()))
		} else if existing == nil {
			if err := h.ensureManualStream(p, run); err != nil {
				return executionFailure(frame, err)
			}
		}
	}
	rows, err := p.recordOnce("admission", playbookRecord(method, argument))
	if err != nil {
		return executionFailure(frame, err)
	}
	result := objectValue(rows[0])
	if result.Get("error") != nil {
		if frame.Get("command") == "start" {
			_, _ = p.stream("finish", nil, "error")
		}
		return complete(result.Copy())
	}
	if reply := h.playbookQueueCall(ctx, j.New("command", "start")); reply.Has("error") {
		return executionFailure(frame, conversations.JobStorageUnavailable(j.String(reply.Get("error"))))
	}
	if reply := h.playbookQueueCall(ctx, j.New("command", "wake")); reply.Has("error") {
		return executionFailure(frame, conversations.JobStorageUnavailable(j.String(reply.Get("error"))))
	}
	if frame.Get("command") == "start" {
		result = j.New("playbookRunId", result.Get("playbookRunId"))
	}
	return complete(j.New("result", result))
}

func (h *Handler) preparePlaybookAdmission(user, command string, request *j.Object) (*j.Object, error) {
	requested := stringValue(request.Get("playbookId"))
	if command == "enqueue" {
		requested = stringValue(request.Get("playbook"))
	}
	entries, err := h.playbookEntries(j.New())
	if err != nil {
		return nil, err
	}
	var book *j.Object
	for _, value := range entries {
		entry := objectValue(value)
		matched := entry.Get("id") == requested
		if command == "enqueue" {
			matched = strings.EqualFold(j.Trim(stringValue(entry.Get("id"))), j.Trim(requested)) || strings.EqualFold(j.Trim(stringValue(entry.Get("name"))), j.Trim(requested))
		}
		if matched {
			book = entry
			break
		}
	}
	if book == nil {
		if command == "enqueue" {
			return nil, failure{500, fmt.Sprintf("Playbook \"%s\" not found", requested)}
		}
		return nil, failure{404, "Playbook not found"}
	}
	if book.Get("invalid") == true {
		return nil, failure{400, stringValue(book.Get("error"))}
	}
	triggering := stringValue(request.Get("triggeringUserId"))
	if triggering == "" {
		triggering = stringValue(request.Get("runAsUserId"))
	}
	if triggering == "" {
		triggering = user
	}
	runAs := stringValue(request.Get("runAsUserId"))
	if runAs == "" {
		runAs = "clara"
		if command == "start" && book.Get("runAs") == "caller" {
			runAs = triggering
		}
	}
	if runAs, err = h.userID(runAs); err != nil {
		return nil, err
	}
	loaded := h.setting(runAs, "load", nil)
	if loaded.Has("error") {
		return nil, errors.New(j.String(loaded.Get("error")))
	}
	settings := objectValue(loaded.Get("result"))
	if command == "start" && !truthy(settings.Get("defaultModel")) {
		return nil, failure{400, "No model selected — configure one in settings"}
	}
	body := objectValue(request.Get("body"))
	if command == "enqueue" {
		body = request
	}
	inputs, err := playbooks.NormalizeInputs(body.Get("inputs"), "inputs")
	if err != nil {
		return nil, failure{400, err.Error()}
	}
	effort := body.Get("reasoning_effort")
	if command == "enqueue" {
		effort = request.Get("reasoningEffort")
	}
	reasoning := response.ModelReasoning(j.New("settings", settings, "selectedEffort", effort)).Get("effort")
	id := stringValue(request.Get("runId"))
	if id == "" {
		id = uuid()
	}
	if command == "enqueue" {
		title := request.Get("title")
		if title == nil {
			title = book.Get("name")
		}
		return j.New("run", j.New("id", id, "scheduleId", "playbook:"+stringValue(book.Get("id"))+":queue", "playbookId", book.Get("id"), "runAsUserId", runAs,
			"title", title, "inputs", inputs, "dedupeKey", request.Get("dedupeKey"), "reasoningEffort", reasoning, "priority", request.Get("priority"), "eligibleAt", float64(time.Now().UnixMilli()))), nil
	}
	hash, err := playbookValue(h.definitions.Execute(j.New("domain", "interpretation", "op", "hash", "args", []any{book}, "userPlaybookDir", filepath.Join(h.root, "playbooks"))))
	if err != nil {
		return nil, err
	}
	return j.New("queue", request.Get("queue"), "explicitReasoning", body.Has("reasoning_effort"), "run",
		j.New("id", id, "playbookId", book.Get("id"), "playbookHash", hash, "reasoningEffort", reasoning, "mode", "manual", "triggeringUserId", triggering,
			"runAsUserId", runAs, "title", book.Get("name"), "status", "queued", "inputs", inputs, "workItemId", id)), nil
}

func (h *Handler) ensureManualStream(p *playbookPump, run *j.Object) error {
	id, generation := stringValue(run.Get("id")), "manual-stream:"+stringValue(run.Get("id"))
	result := h.playbookStreamCall(j.New("host", p.x.node, "id", id, "command", "ensure", "callId", generation))
	state := objectValue(objectValue(result.Get("result")).Get("stream"))
	if state.Get("lastCall") == generation {
		result = h.playbookStreamCall(j.New("host", p.x.node, "id", id, "command", "emit", "callId", generation+":waiting",
			"event", j.New("type", "node:waiting", "id", "queued", "label", run.Get("title"), "reason", "work_queue")))
		state = objectValue(objectValue(result.Get("result")).Get("stream"))
	}
	return h.retainPlaybookStream(p.x.host.ObservationContext(), p.user, p.x.node, id, state)
}

func (h *Handler) activePlaybookRunID(ctx context.Context, user, book string) (string, error) {
	work, err := h.runtimeRead(ctx, user, "getActiveWorkItemForPlaybook", book)
	if err != nil {
		return "", err
	}
	if work != nil {
		return stringValue(objectValue(work).Get("id")), nil
	}
	value, err := h.callback(ctx, "playbookGuard", user, j.New("op", "get", "playbookId", book))
	return stringValue(objectValue(objectValue(value).Get("active")).Get("runId")), err
}

func (h *Handler) cancelManualExecution(ctx context.Context, p *playbookPump, request *j.Object) (bool, error) {
	book, id := stringValue(request.Get("playbookId")), stringValue(request.Get("runId"))
	expected := id != ""
	if !expected {
		var err error
		id, err = h.activePlaybookRunID(ctx, p.user, book)
		if err != nil {
			return false, err
		}
	}
	if id == "" {
		return false, nil
	}
	value, err := h.runtimeRead(ctx, p.user, "getPlaybookRun", id)
	if err != nil {
		return false, err
	}
	run := objectValue(value)
	if expected && run.Get("playbookId") != book || request.Get("visible") == true && run != nil && !playbookVisible(run, p.user) {
		return false, nil
	}
	p.frame.Set("runId", id)
	if err := p.retain(); err != nil {
		return false, err
	}
	aborted := h.cancelNativePlaybook(p.x.node, id, "", context.Canceled)
	state, _ := h.watchPlaybookStream(p.x.node, id)
	if state.Get("status") == "running" {
		aborted = true
		for _, command := range []string{"abort", "emit", "finish"} {
			reply := h.playbookStreamCall(j.New("host", p.x.node, "id", id, "command", command, "callId", stringValue(p.frame.Get("callId"))+":"+command,
				"event", j.New("type", "cancelled"), "status", "cancelled"))
			if err := h.retainPlaybookStream(p.x.host.ObservationContext(), p.user, p.x.node, id, objectValue(objectValue(reply.Get("result")).Get("stream"))); err != nil {
				return false, err
			}
		}
	}
	operations := []any{playbookRecord("cancelQueuedManualExecution", j.New("playbookId", book, "runId", id))}
	if step := stringValue(request.Get("stepId")); step != "" {
		value, err := h.runtimeRead(ctx, p.user, "getPlaybookRunStep", id, step)
		if err != nil {
			return false, err
		}
		if record := objectValue(value); record != nil && containsString([]string{"queued", "running", "waiting", "pending"}, stringValue(record.Get("status"))) {
			operations = append(operations, playbookRecord("upsertPlaybookRunStep", record.Copy().Merge(j.New("status", "cancelled", "error", "Cancelled", "completedAt", float64(time.Now().UnixMilli())))))
		}
	}
	rows, err := p.recordOnce("cancel", operations...)
	if err != nil {
		return false, err
	}
	return aborted || rows[0] == true || len(rows) > 1, nil
}
