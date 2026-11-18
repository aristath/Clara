package domains

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"slices"
	"strings"

	media "github.com/aristath/go-media"
	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginPlaybookTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "playbook-tool-prepare")
	return h.playbookToolStep(ctx, q)
}

func (h *Handler) playbookScope(q *j.Object) (*j.Object, *j.Object) {
	data := objectValue(q.Get("context"))
	if !truthy(data.Get("profile")) {
		return nil, nil
	}
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	loaded := h.setting(user, "load", nil)
	q.Set("observation", h.settings.Checkpoint())
	if loaded.Get("error") != nil {
		return nil, loaded
	}
	return j.New("profile", data.Get("profile"), "sessionId", data.Get("sessionId"), "settings", loaded.Get("result")), nil
}

func (h *Handler) playbookToolStep(ctx context.Context, q *j.Object) *j.Object {
	if q.Get("stage") == "playbook-tool-result" {
		return h.finishPlaybookTool(ctx, q)
	}
	if q.Get("stage") == "playbook-tool-list" {
		return h.finishPlaybookList(ctx, q)
	}
	args, data := objectValue(q.Get("args")), objectValue(q.Get("context"))
	name := stringValue(q.Get("op"))
	if name == "read_playbook_run" {
		value := args.Get("run_id")
		if value == nil {
			value = args.Get("runId")
		}
		runID, err := h.toolString(j.New("run_id", value), "run_id", true)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		runID = j.Trim(runID)
		value = args.Get("wait_seconds")
		if value == nil {
			value = args.Get("waitSeconds")
		}
		wait, err := h.toolNumber(j.New("wait_seconds", value), "wait_seconds")
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		seconds := float64(0)
		if wait != nil {
			seconds = wait.(float64)
		}
		if seconds < 0 {
			return h.retainToolReply(ctx, q, j.New("error", "wait_seconds must be greater than or equal to 0"))
		}
		q.Set("playbookRunId", runID)
		return h.playbookEffect(ctx, q, j.New("kind", "playbook-read", "runId", runID, "waitSeconds", math.Min(300, math.Floor(seconds))))
	}
	if name == "run_playbook" {
		if ctx.Err() != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, context.Cause(ctx)))
		}
		if truthy(data.Get("playbookId")) {
			return h.retainToolReply(ctx, q, j.New("error", "Use the runPlaybook() helper for nested playbooks; queueing and waiting inside a running playbook would deadlock"))
		}
	}
	var scope *j.Object
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	directory := stringValue(q.Get("directory"))
	if directory == "" {
		directory = filepath.Join(h.root, "users", user, "chats")
	}
	allowed := func(definition *j.Object) *j.Object {
		return h.authorizeNativeTool(j.New("command", "authorize-playbook", "playbook", definition, "directory", directory, "userId", user, "scope", scope))
	}
	if name == "list_playbooks" {
		var failure *j.Object
		scope, failure = h.playbookScope(q)
		if failure != nil {
			return h.waitRequestTool(ctx, q, failure)
		}
		entries, err := h.playbookEntries(q)
		if err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		rows := []any{}
		for _, value := range entries {
			definition := objectValue(value)
			if definition.Get("invalid") == true {
				continue
			}
			if denied := allowed(definition); denied != nil {
				if denied.Get("retryable") == true {
					return h.waitRequestTool(ctx, q, denied)
				}
				continue
			}
			description := definition.Get("description")
			if description == nil {
				description = ""
			}
			rows = append(rows, j.New("id", definition.Get("id"), "name", definition.Get("name"), "description", description))
		}
		q.Merge(j.New("stage", "playbook-tool-list", "playbookEntries", rows))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	requested := args.Get("playbook_id")
	if requested == nil {
		requested = args.Get("playbook")
	}
	id, err := h.toolString(j.New("playbook_id", requested), "playbook_id", true)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	id = j.Trim(id)
	definition, err := h.toolPlaybook(q, id)
	if err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	if definition == nil {
		return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("Playbook \"%s\" not found", id)))
	}
	var failure *j.Object
	scope, failure = h.playbookScope(q)
	if failure != nil {
		return h.waitRequestTool(ctx, q, failure)
	}
	if failure := allowed(definition); failure != nil {
		if failure.Get("retryable") == true {
			return h.waitRequestTool(ctx, q, failure)
		}
		return h.retainToolReply(ctx, q, failure)
	}
	inputs, err := playbooks.NormalizeInputs(args.Get("inputs"), "inputs")
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	effect := j.New("kind", "playbook-run", "playbookId", definition.Get("id"))
	if data.Get("parentJobId") != nil {
		// Preserve explicit attachment to an accepted manual run.
		effect.Set("runId", data.Get("parentJobId"))
	}
	if inputs != nil {
		effect.Set("inputs", inputs)
	}
	if args.Has("reasoning_effort") {
		effect.Set("reasoning_effort", args.Get("reasoning_effort"))
	}
	return h.playbookEffect(ctx, q, effect)
}

func (h *Handler) playbookEffect(ctx context.Context, q, effect *j.Object) *j.Object {
	if ctx.Err() != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, context.Cause(ctx)))
	}
	q.Del("stage")
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) finishPlaybookList(ctx context.Context, q *j.Object) *j.Object {
	entries := values(q.Get("playbookEntries"))
	lines := []string{}
	for _, value := range entries {
		row := objectValue(value)
		line := "- " + stringValue(row.Get("id")) + ": " + stringValue(row.Get("name"))
		if description := j.Trim(stringValue(row.Get("description"))); description != "" {
			line += " - " + description
		}
		lines = append(lines, line)
	}
	listing := strings.Join(lines, "\n")
	if listing == "" {
		listing = "(none)"
	}
	text, err := h.llmString("tool_results.playbook.list", map[string]any{"count": len(entries), "playbooks": listing})
	if err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", text, "data", j.New("count", len(entries), "playbooks", entries))))
}

func (h *Handler) playbookEffectOutcome(ctx context.Context, q, outcome *j.Object) *j.Object {
	if outcome.Get("error") != nil {
		if q.Get("op") == "read_playbook_run" && ctx.Err() == nil && outcome.Get("code") != "ABORT_ERR" {
			return h.retainToolReply(ctx, q, playbookReadFailure(stringValue(q.Get("playbookRunId")), j.String(outcome.Get("error"))))
		}
		return h.retainToolReply(ctx, q, outcome.Copy())
	}
	q.Del("effect")
	q.Merge(j.New("stage", "playbook-tool-result", "playbookRaw", outcome.Get("result")))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func playbookReadFailure(id, message string) *j.Object {
	return j.New("result", j.New("ok", false, "text", fmt.Sprintf("Could not read playbook run \"%s\": %s", id, message), "data", j.New("runId", id, "status", "not_found")))
}

func (h *Handler) finishPlaybookTool(ctx context.Context, q *j.Object) *j.Object {
	raw := objectValue(q.Get("playbookRaw"))
	run, output := objectValue(raw.Get("run")), objectValue(raw.Get("output"))
	structured := (*j.Object)(nil)
	if run.Get("status") == "succeeded" && output != nil {
		structured = decodeToolPlaybookResult(output.Get("output"))
	}
	for _, value := range values(structured.Get("attachments")) {
		attachment := objectValue(value)
		if isToolSpeechSettings(attachment.Get("speech")) {
			continue
		}
		asset, err := h.assetCall(context.WithoutCancel(ctx), q, "asset", media.Record{"id": attachment.Get("assetId"), "observed": true})
		if err != nil && !errors.Is(err, media.ErrPublicationDeleted) {
			return h.waitRequestTool(ctx, q, mediaReply(nil, err))
		}
		if asset == nil || err != nil {
			err := errors.New("Playbook result image is not available in this user's media library")
			if q.Get("op") == "read_playbook_run" {
				return h.retainToolReply(ctx, q, playbookReadFailure(stringValue(q.Get("playbookRunId")), err.Error()))
			}
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
	}
	status := stringValue(run.Get("status"))
	waited, _ := raw.Get("waitedMs").(float64)
	text := formatPlaybookRunResult(run, output, waited)
	ok := any(!slices.Contains([]string{"failed", "cancelled", "interrupted"}, status))
	if structured != nil {
		ok = structured.Get("ok")
		if ok == false {
			text = stringValue(structured.Get("text"))
		}
	}
	data := j.New("runId", run.Get("id"), "playbookId", run.Get("playbookId"), "status", run.Get("status"), "final", slices.Contains([]string{"succeeded", "failed", "cancelled", "interrupted"}, status), "currentStepId", run.Get("currentStepId"), "outputStepId", output.Get("stepId"), "waitedSeconds", math.Floor(waited/1000+0.5))
	if truthy(structured.Get("data")) {
		data.Set("output", structured.Get("data"))
	}
	result := j.New("ok", ok, "text", text, "data", data)
	for _, field := range []string{"attachments", "artifacts"} {
		if len(values(structured.Get(field))) > 0 {
			result.Set(field, structured.Get(field))
		}
	}
	return h.retainToolReply(ctx, q, j.New("result", result))
}

func formatPlaybookRunResult(run, output *j.Object, waitedMs float64) string {
	if slices.Contains([]string{"failed", "cancelled", "interrupted"}, stringValue(run.Get("status"))) {
		return formatMediaPlaybookFailure(run, output, waitedMs)
	}
	prefix, waited := playbookRunHeading(run, waitedMs)
	if run.Get("status") == "succeeded" {
		if output == nil {
			return prefix + " succeeded." + waited + "\nNo final step output was recorded."
		}
		text := output.Get("output")
		if result := decodeToolPlaybookResult(text); result != nil {
			text = result.Get("text")
		}
		return prefix + " succeeded." + waited + "\nFinal output from " + playbookOutputLabel(output) + ":\n" + j.String(text)
	}
	current := ""
	if truthy(run.Get("currentStepId")) {
		current = " Current step: " + j.String(run.Get("currentStepId")) + "."
	}
	return prefix + " is " + j.String(run.Get("status")) + "." + current + waited
}
