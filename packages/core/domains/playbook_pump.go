package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The canonical pump composes the existing runtime store and execution driver.
// Its frame is retained by the same opaque host observation used by native tools;
// it creates neither another runtime-files writer nor a second durable ledger.
type playbookPump struct {
	x           *executionRuntime
	user        string
	frame       *j.Object
	emit        func(*j.Object) error
	mu          sync.Mutex
	observation context.Context
}

func (p *playbookPump) observationContext() context.Context {
	if p.observation != nil {
		return p.observation
	}
	return p.x.host.ObservationContext()
}

func (p *playbookPump) stream(command string, event *j.Object, status string) (bool, error) {
	id := stringValue(p.frame.Get("streamId"))
	if id == "" {
		id = stringValue(p.frame.Get("runId"))
	}
	callID := uuid()
	if cursor := objectValue(p.frame.Get("cursor")); cursor.Get("emission") != nil && command == "emit" {
		callID = fmt.Sprintf("%s:stream:%g", stringValue(p.frame.Get("callId")), contextNumber(cursor.Get("sequence")))
	}
	if command == "finish" {
		callID = stringValue(p.frame.Get("callId")) + ":stream:finish"
	}
	before, _ := p.x.handler.watchPlaybookStream(p.x.node, id)
	reply := p.x.handler.playbookStreamCall(j.New("host", p.x.node, "id", id, "command", command,
		"callId", callID, "event", event, "status", status))
	if reply.Has("error") {
		return false, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
	}
	if p.frame.Get("native") == true {
		state := objectValue(objectValue(reply.Get("result")).Get("stream"))
		if err := p.x.handler.retainPlaybookStream(p.x.host.ObservationContext(), p.user, p.x.node, id, state); err != nil {
			return false, err
		}
	}
	return before.Get("lastCall") != callID, nil
}

func (h *Handler) retainPlaybookStream(ctx context.Context, user, host, id string, state *j.Object) error {
	warned := false
	for {
		if _, err := h.contextProvider(ctx, user, "playbook-transport", j.New("host", host, "id", id, "stream", state, "line", state.Get("line"), "terminal", state.Get("terminal"))); err == nil {
			return nil
		} else if !warned {
			log.Printf("Native playbook retains its replay while transport publication recovers: %v", err)
			warned = true
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

func playbookRecord(method string, args ...any) *j.Object {
	return j.New("method", method, "args", args)
}

func (p *playbookPump) retain() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.retainLocked()
}

func (p *playbookPump) retainLocked() error {
	return p.x.retainInvocationFrame(p.observationContext(), p.user, p.frame)
}

func (p *playbookPump) observeCursor(state *j.Object) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.frame.Set("cursor", state)
	return p.retainLocked()
}

func (p *playbookPump) finishRecord() ([]any, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.finishRecordLocked()
}

func (p *playbookPump) finishRecordLocked() ([]any, error) {
	pending := objectValue(p.frame.Get("record"))
	if pending == nil {
		return nil, nil
	}
	ctx := p.observationContext()
	reply := objectValue(pending.Get("reply"))
	if reply == nil {
		var err error
		reply, err = p.x.playbookRecords(ctx, p.user, stringValue(pending.Get("id")), values(pending.Get("operations"))...)
		if err != nil {
			return nil, err
		}
		pending.Set("reply", reply)
		if err := p.retainLocked(); err != nil {
			return nil, err
		}
	}
	result, failure := providerOutcome(reply)
	var unavailable *conversations.JobStorageError
	var uncertain *conversations.JobOutcomeUnknown
	if errors.As(failure, &unavailable) || errors.As(failure, &uncertain) {
		return nil, failure
	}
	if failure == nil && len(values(result)) != len(values(pending.Get("operations"))) {
		return nil, conversations.JobStorageUnavailable("Playbook record observation is incomplete; its original receipt remains retained")
	}
	if purpose := stringValue(pending.Get("purpose")); failure != nil || purpose != "" {
		outcome := j.New("purpose", purpose, "value", result)
		if failure != nil {
			outcome.Set("error", failure.Error())
		}
		p.frame.Set("recordOutcome", outcome)
		if err := p.retainLocked(); err != nil {
			return nil, err
		}
	}
	warned := false
	for {
		if err := p.x.acknowledgePlaybookRecords(ctx, p.user, stringValue(pending.Get("id")), reply.Get("receipt")); err == nil {
			break
		}
		if !warned {
			log.Printf("Saved playbook record retains its acknowledgement for recovery")
			warned = true
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
	p.frame.Del("record")
	if err := p.retainLocked(); err != nil {
		return nil, err
	}
	return values(result), failure
}

func (p *playbookPump) record(operations ...any) ([]any, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.recordLocked("", operations...)
}

// Only the current acknowledged publication is retained. This is part of the
// existing continuation, not an event history or a second store.
func (p *playbookPump) recordOnce(purpose string, operations ...any) ([]any, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if pending := objectValue(p.frame.Get("record")); pending != nil {
		if pending.Get("purpose") != purpose {
			return nil, conversations.JobStorageUnavailable("The original playbook publication still needs recovery")
		}
		return p.finishRecordLocked()
	}
	if outcome := objectValue(p.frame.Get("recordOutcome")); outcome.Get("purpose") == purpose {
		if outcome.Has("error") {
			return nil, errors.New(stringValue(outcome.Get("error")))
		}
		return values(outcome.Get("value")), nil
	}
	return p.recordLocked(purpose, operations...)
}

func (p *playbookPump) recordLocked(purpose string, operations ...any) ([]any, error) {
	if p.frame.Get("record") != nil {
		return nil, conversations.JobStorageUnavailable("The original playbook record publication still needs recovery")
	}
	sequence := contextNumber(p.frame.Get("recordSequence")) + 1
	p.frame.Set("recordSequence", sequence)
	p.frame.Set("record", j.New("id", fmt.Sprintf("%s:%g", stringValue(p.frame.Get("callId")), sequence), "purpose", purpose, "operations", operations))
	if err := p.retainLocked(); err != nil {
		return nil, err
	}
	return p.finishRecordLocked()
}

func (p *playbookPump) activity(playbook *j.Object, kind string, data *j.Object, publication ...string) {
	event := j.New("type", kind, "scope", "playbook", "runId", p.frame.Get("runId"),
		"playbookId", playbook.Get("id"), "playbookName", playbook.Get("name"), "userId", p.user).Merge(data)
	source := ""
	if len(publication) > 0 {
		source = publication[0]
	}
	id := fmt.Sprintf("playbook:%x", sha256.Sum256(j.Encode([]any{p.frame.Get("runId"), kind, source})))
	p.x.handler.publishRunActivity(p.observationContext(), p.user, id, event, true)
}

func (p *playbookPump) complete(status string) (string, error) {
	p.frame.Set("completed", j.New("status", status))
	err := p.retain()
	if err == nil {
		bus := p.x.handler.activity
		bus.mu.Lock()
		for id, envelope := range bus.publications {
			event := objectValue(envelope.Get("event"))
			if event.Get("scope") == "playbook" && event.Get("userId") == p.user && event.Get("runId") == p.frame.Get("runId") {
				delete(bus.publications, id)
			}
		}
		bus.mu.Unlock()
	}
	return status, err
}

func (p *playbookPump) finishRun(ctx context.Context, playbook *j.Object, status string, failure any, exceptional bool) (string, error) {
	p.frame.Set("terminal", j.New("status", status, "failure", failure, "exceptional", exceptional))
	if err := p.retain(); err != nil {
		return "", err
	}
	if _, err := p.stream("finish", nil, status); err != nil {
		return "", err
	}
	runID := stringValue(p.frame.Get("runId"))
	operations := []any{}
	if !errors.Is(context.Cause(ctx), conversations.ErrJobShutdown) {
		canonical := map[string]string{"done": "succeeded", "error": "failed", "cancelled": "cancelled"}[status]
		operations = append(operations, playbookRecord("updatePlaybookRun", runID, j.New("status", canonical, "currentStepId", nil, "completedAt", conversationTime(ctx).UnixMilli(), "error", failure)))
	}
	kind, payload := "run_end", j.New("status", status, "error", failure)
	if exceptional {
		kind, payload = "run_error", j.New("type", "error", "error", failure)
	}
	operations = append(operations, playbookRecord("appendPlaybookRunEvent", runID, kind, payload, nil))
	if _, err := p.recordOnce("finish", operations...); err != nil {
		return "", err
	}
	if exceptional {
		p.activity(playbook, "playbook.failed", j.New("error", failure))
	} else {
		p.activity(playbook, "playbook.finished", j.New("status", status))
	}
	return p.complete(status)
}

func (p *playbookPump) eventActivity(playbook, event *j.Object, publication string) {
	p.activity(playbook, "playbook.event", j.New("event", event), publication)
	kind, fields := "", j.New("stepId", playbookEventKey(event))
	copyField := func(source, target string) {
		if event.Has(source) {
			fields.Set(target, event.Get(source))
		}
	}
	switch event.Get("type") {
	case "node:start":
		kind = "playbook.step.started"
		copyField("label", "label")
		copyField("summary", "paramsSummary")
	case "node:waiting":
		kind = "playbook.step.waiting"
		copyField("label", "label")
		copyField("reason", "reason")
	case "node:token":
		kind = "playbook.step.token"
		copyField("text", "text")
	case "node:complete":
		kind = "playbook.step.finished"
		copyField("label", "label")
		copyField("output", "output")
	case "node:error":
		kind = "playbook.step.failed"
		copyField("label", "label")
		copyField("error", "error")
	case "node:warn":
		kind = "playbook.step.warning"
		copyField("label", "label")
		copyField("warning", "warning")
	case "magi:output":
		kind = "playbook.magi.output"
		copyField("label", "label")
		copyField("output", "output")
	case "cancelled":
		kind, fields = "playbook.cancelled", j.New()
	case "error":
		kind, fields = "playbook.error", j.New("error", event.Get("error"))
	}
	if kind != "" {
		p.activity(playbook, kind, fields, publication)
	}
}

// execute receives the resolved scope, reasoning, serialized inputs and canonical
// resume. It must await emit: that acknowledgement saves the event before the
// cursor may advance or retire an accepted child receipt.
func (p *playbookPump) run(ctx context.Context, request *j.Object, execute func(*j.Object, func(*j.Object) error) error) (string, error) {
	if completed := objectValue(p.frame.Get("completed")); completed != nil {
		return stringValue(completed.Get("status")), nil
	}
	// A replaced Core first settles the original accepted data operation. It
	// must not give its result to an unrelated bootstrap read or repeat it.
	_, recordFailure := p.finishRecord()
	if recordFailure != nil && (p.frame.Get("record") != nil || errors.Is(recordFailure, conversations.ErrJobDetached)) {
		return "", recordFailure
	}
	if outcome := objectValue(p.frame.Get("recordOutcome")); outcome.Has("error") {
		recordFailure = errors.New(stringValue(outcome.Get("error")))
	}
	h := p.x.handler
	runID := stringValue(p.frame.Get("runId"))
	playbook, settings := objectValue(request.Get("playbook")), objectValue(request.Get("settings"))
	if terminal := objectValue(p.frame.Get("terminal")); terminal != nil {
		return p.finishRun(ctx, playbook, stringValue(terminal.Get("status")), terminal.Get("failure"), terminal.Get("exceptional") == true)
	}
	prepared := objectValue(p.frame.Get("prepared"))
	var rows []any
	var err error
	var run, savedScope, scope, target *j.Object
	var cwd any
	metadata := objectValue(prepared.Get("metadata"))
	if metadata == nil {
		metadata = j.New()
	}
	reasoning := prepared.Get("reasoningEffort")
	if prepared == nil {
		rows, err = p.record(playbookRecord("getPlaybookRun", runID), playbookRecord("listPlaybookRunEvents", runID, 1))
		if err != nil {
			return "", err
		}
		run = objectValue(rows[0])
		for _, value := range values(rows[1]) {
			event := objectValue(value)
			if event.Get("eventType") == "permission_scope" {
				savedScope = objectValue(event.Get("payload"))
				break
			}
		}
		scope = objectValue(request.Get("toolPermissionScope"))
		if scope == nil && conversations.IsInnerProfile(stringValue(savedScope.Get("profile"))) {
			scope = savedScope.Copy().Merge(j.New("settings", settings))
		}
		if scope == nil && stringValue(run.Get("triggeringUserId")) != "" {
			metadata, err := h.jobCall(stringValue(run.Get("triggeringUserId")), "getMetadata", runID)
			if err != nil {
				return "", err
			}
			owner := objectValue(objectValue(metadata).Get("owner"))
			if conversations.IsInnerProfile(stringValue(owner.Get("profile"))) {
				scope = j.New("profile", owner.Get("profile"), "sessionId", owner.Get("sessionId"), "settings", settings)
			}
		}
		reasoning = request.Get("reasoningEffort")
		if !request.Has("reasoningEffort") {
			reasoning = run.Get("reasoningEffort")
			if reasoning == nil {
				reasoning = response.ModelReasoning(j.New("settings", settings)).Get("effort")
			}
		}
		collectMetadata := func() error {
			reply := h.definitions.Execute(j.New("domain", "interpretation", "op", "target", "args", []any{playbook}))
			if problem := objectValue(reply.Get("error")); problem != nil {
				return errors.New(stringValue(problem.Get("message")))
			}
			target = objectValue(reply.Get("value"))
			reply = h.definitions.Execute(j.New("domain", "interpretation", "op", "execution-metadata", "args", []any{target.Get("steps")}))
			if problem := objectValue(reply.Get("error")); problem != nil {
				return errors.New(stringValue(problem.Get("message")))
			}
			metadata = objectValue(reply.Get("value"))
			reply = h.privateDomainCall(ctx, j.New("domain", "paths", "op", "resolvePlaybookCwd", "user", p.user, "value", playbook.Get("id"), "cwd", target.Get("cwd")))
			if reply.Has("error") {
				return errors.New(stringValue(reply.Get("error")))
			}
			cwd = reply.Get("result")
			return nil
		}
		if err := collectMetadata(); err != nil {
			// Metadata is an aid to canonical resume. The actual executor still
			// prepares its target; a metadata failure cannot bootstrap empty state
			// or silently skip the requested execution.
			log.Printf("Could not collect step metadata for run %s: %v", runID, err)
		}
		p.activity(playbook, "playbook.started", j.New("reasoningEffort", reasoning))
	}
	streamID := stringValue(p.frame.Get("streamId"))
	if streamID == "" {
		streamID = runID
	}
	if state, _ := h.watchPlaybookStream(p.x.node, streamID); state == nil {
		if _, err := p.stream("start", nil, ""); err != nil {
			return "", err
		}
	}
	viewerFailed := false
	publish := func(event *j.Object) error {
		emitted, err := p.stream("emit", event, "")
		if err != nil {
			return err
		}
		stream, _ := h.watchPlaybookStream(p.x.node, streamID)
		publication := stringValue(stream.Get("lastCall"))
		if emitted && p.emit != nil && !viewerFailed {
			if err := p.emit(event); err != nil {
				viewerFailed = true
				log.Printf("Playbook viewer disconnected; execution continues: %v", err)
			}
		}
		p.eventActivity(playbook, event, publication)
		return nil
	}
	finish := func(status string, failure any, exceptional bool) (string, error) {
		return p.finishRun(ctx, playbook, status, failure, exceptional)
	}
	fail := func(err error) (string, error) {
		var unavailable *conversations.JobStorageError
		if errors.Is(err, conversations.ErrJobDetached) || errors.As(err, &unavailable) {
			return "", err
		}
		if emitErr := publish(j.New("type", "error", "error", err.Error())); emitErr != nil {
			return "", emitErr
		}
		return finish("error", err.Error(), true)
	}
	if recordFailure != nil {
		return fail(recordFailure)
	}
	if prepared == nil {
		if run == nil {
			message := fmt.Sprintf("Cannot start playbook run %s: durable playbook run record does not exist", runID)
			if err := publish(j.New("type", "error", "error", message)); err != nil {
				return "", err
			}
			if _, err := p.stream("finish", nil, "error"); err != nil {
				return "", err
			}
			p.activity(playbook, "playbook.failed", j.New("error", message))
			return p.complete("error")
		}
		startedAt := run.Get("startedAt")
		if startedAt == nil {
			startedAt = float64(conversationTime(ctx).UnixMilli())
		}
		if _, err := p.record(playbookRecord("updatePlaybookRun", runID, j.New("reasoningEffort", reasoning, "status", "running", "startedAt", startedAt, "completedAt", nil))); err != nil {
			return "", err
		}
		if scope != nil && conversations.IsInnerProfile(stringValue(scope.Get("profile"))) && savedScope == nil {
			if _, err := p.record(playbookRecord("appendPlaybookRunEvent", runID, "permission_scope", scope.Without("settings"), nil)); err != nil {
				return fail(err)
			}
		}
		rows, err = p.record(playbookRecord("prepareExecutionResume", runID, metadata, cwd))
		if err != nil {
			return fail(err)
		}
		resume := objectValue(rows[0])
		if _, err := p.recordOnce("run-start", playbookRecord("appendPlaybookRunEvent", runID, "run_start", j.New("playbookId", playbook.Get("id"), "reasoningEffort", reasoning, "resumed", resume != nil, "resumeStepCount", len(objectValue(resume.Get("outputs")).Keys())), nil)); err != nil {
			return fail(err)
		}
		serialized := h.definitions.Execute(j.New("domain", "interpretation", "op", "serialize-inputs", "args", []any{request.Get("initialOutputs")}))
		if problem := objectValue(serialized.Get("error")); problem != nil {
			return fail(errors.New(stringValue(problem.Get("message"))))
		}
		prepared = request.Copy().Merge(j.New("scope", scope, "reasoningEffort", reasoning, "resume", resume, "target", target, "cwd", cwd,
			"directory", filepath.Join(h.root, "users", p.user, "chats"), "outputs", serialized.Get("value"), "metadata", metadata))
		p.frame.Set("prepared", prepared)
		if err := p.retain(); err != nil {
			return "", err
		}
	}
	firstNodeError := p.frame.Get("firstNodeError")
	err = execute(prepared, func(event *j.Object) error {
		if event.Get("type") != "node:token" {
			purpose := ""
			if cursor := objectValue(p.frame.Get("cursor")); cursor.Get("emission") != nil {
				purpose = fmt.Sprintf("cursor:%g", contextNumber(cursor.Get("sequence")))
			}
			operation := playbookRecord("recordExecutionEvent", runID, event, metadata, reasoning, errors.Is(context.Cause(ctx), conversations.ErrJobShutdown))
			var rows []any
			var err error
			if purpose != "" {
				rows, err = p.recordOnce(purpose, operation)
			} else {
				rows, err = p.record(operation)
			}
			if err != nil {
				return err
			}
			if firstNodeError == nil && len(rows) > 0 && rows[0] != nil {
				firstNodeError = rows[0]
				p.frame.Set("firstNodeError", firstNodeError)
				if err := p.retain(); err != nil {
					return err
				}
			}
		}
		return publish(event)
	})
	if err != nil {
		return fail(err)
	}
	if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
		return "", conversations.ErrJobDetached
	}
	status := "done"
	if ctx.Err() != nil {
		status = "cancelled"
	} else if truthy(firstNodeError) {
		status = "error"
	}
	return finish(status, firstNodeError, false)
}
