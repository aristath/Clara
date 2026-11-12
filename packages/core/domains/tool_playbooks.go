package domains

import (
	"context"
	"fmt"
	"math"
	"path/filepath"
	"sort"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

func (h *Handler) playbookEntries(q *j.Object) ([]any, error) {
	if err := h.definitions.ObserveDefinitionSources(objectValue(q.Get("definitionSources"))); err != nil {
		return nil, err
	}
	source, err := h.registrySource(q)
	if source != nil {
		q.Set("source", source)
	}
	if err != nil {
		return nil, err
	}
	entries, err := h.definitions.ListDefinitionEntries(filepath.Join(h.appRoot, "data/playbooks"), filepath.Join(h.root, "playbooks"))
	q.Set("definitionSources", wireObject(h.definitions.DefinitionSources()))
	if err != nil || len(entries) < 2 {
		return entries, err
	}
	order, err := workspace.NewLocaleOrder()
	if err != nil {
		return nil, err
	}
	defer order.Close()
	sort.SliceStable(entries, func(i, k int) bool {
		a, b := objectValue(entries[i]), objectValue(entries[k])
		if compared := order.CompareString(stringValue(a.Get("name")), stringValue(b.Get("name"))); compared != 0 {
			return compared < 0
		}
		return order.CompareString(stringValue(a.Get("id")), stringValue(b.Get("id"))) < 0
	})
	return entries, order.Err()
}

func (h *Handler) toolPlaybook(q *j.Object, name string) (*j.Object, error) {
	needle := cases.Lower(language.Und).String(j.Trim(name))
	if needle == "" {
		return nil, nil
	}
	entries, err := h.playbookEntries(q)
	if err != nil {
		return nil, err
	}
	var unavailable string
	for _, value := range entries {
		entry := objectValue(value)
		if entry.Get("invalid") == true && entry.Get("storage") == true {
			unavailable = stringValue(entry.Get("error"))
		}
		if entry.Get("invalid") != true && (cases.Lower(language.Und).String(stringValue(entry.Get("id"))) == needle || cases.Lower(language.Und).String(stringValue(entry.Get("name"))) == needle) {
			return entry, nil
		}
	}
	if unavailable != "" {
		// An unreadable copy may own this display name; absence is inconclusive.
		return nil, conversations.JobStorageUnavailable(unavailable)
	}
	return nil, nil
}

func (h *Handler) beginMediaPlaybookTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "tool-playbook-prepare")
	hold := func(failure *j.Object) *j.Object {
		return h.retainToolReply(ctx, q, failure.Copy().Merge(j.New("next", q, "delay", 250, "storage", true, "retryable", true)))
	}
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	loaded := h.setting(user, "load", nil)
	q.Set("observation", h.settings.Checkpoint())
	if loaded.Get("error") != nil {
		return hold(loaded)
	}
	settings := objectValue(loaded.Get("result"))
	name := stringValue(q.Get("op"))
	id := "generate-clara-image"
	inputs := objectValue(q.Get("args")).Copy()
	if name == "generate_video" {
		id = "generate-clara-video"
	} else if name == "edit_image" {
		inputs.Set("operation", "edit")
	} else {
		inputs.Set("operation", "generate")
	}
	definition, err := h.toolPlaybook(q, id)
	if err != nil {
		return hold(fileReply(nil, err))
	}
	if definition == nil {
		return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("Playbook \"%s\" not found", id)))
	}
	var scope *j.Object
	if toolContext := objectValue(q.Get("context")); stringValue(toolContext.Get("profile")) != "" {
		scope = j.New("profile", toolContext.Get("profile"), "settings", settings)
		if toolContext.Has("sessionId") {
			scope.Set("sessionId", toolContext.Get("sessionId"))
		}
	}
	if failure := h.authorizeNativeTool(j.New("command", "authorize-playbook", "playbook", definition, "directory", q.Get("directory"), "userId", user, "scope", scope)); failure != nil {
		if failure.Get("retryable") == true {
			return hold(failure)
		}
		return h.retainToolReply(ctx, q, failure)
	}
	effect := j.New("kind", "tool-playbook", "playbookId", id, "inputs", inputs, "settings", settings)
	if scope != nil {
		effect.Set("scope", scope)
	}
	q.Del("stage")
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func decodeToolPlaybookResult(output any) *j.Object {
	text, ok := output.(string)
	if !ok {
		return nil
	}
	value, err := j.Decode([]byte(text))
	if err != nil {
		return nil
	}
	envelope := objectValue(value)
	result := objectValue(envelope.Get("result"))
	_, hasOK := result.Get("ok").(bool)
	_, hasText := result.Get("text").(string)
	if envelope.Get("type") != "playbook-result" || !hasOK || !hasText {
		return nil
	}
	return result
}

func mediaPlaybookResult(raw *j.Object) *j.Object {
	output := raw.Get("output")
	waitedMs, _ := raw.Get("waitedMs").(float64)
	if run := objectValue(raw.Get("run")); run != nil {
		if run.Get("status") != "succeeded" {
			return j.New("result", j.New("ok", false, "text", formatMediaPlaybookFailure(run, objectValue(output), waitedMs), "data", j.New("runId", run.Get("id"), "status", run.Get("status"))))
		}
		output = objectValue(output).Get("output")
	}
	if result := decodeToolPlaybookResult(output); result != nil {
		return j.New("result", result)
	}
	return j.New("error", "Media playbook returned no structured result; inspect the existing run before repeating it")
}

func playbookRunHeading(run *j.Object, waitedMs float64) (string, string) {
	waited := ""
	if waitedMs >= 500 {
		waited = fmt.Sprintf(" Waited %.0fs.", math.Floor(waitedMs/1000+0.5))
	}
	title := ""
	if text := stringValue(run.Get("title")); text != "" {
		title = " \"" + text + "\""
	}
	return fmt.Sprintf("Playbook run%s (%s)", title, stringValue(run.Get("id"))), waited
}

func playbookOutputLabel(output *j.Object) string {
	label := "last completed step"
	if value := output.Get("label"); value != nil {
		label = j.String(value)
	} else if value := output.Get("stepId"); value != nil {
		label = j.String(value)
	}
	return label
}

func formatMediaPlaybookFailure(run, output *j.Object, waitedMs float64) string {
	prefix, waited := playbookRunHeading(run, waitedMs)
	switch run.Get("status") {
	case "failed":
		message := run.Get("error")
		if message == nil {
			message = "unknown error"
		}
		text := prefix + " failed: " + j.String(message) + "." + waited
		if output != nil {
			text += "\nLast completed output from " + playbookOutputLabel(output) + ":\n" + stringValue(output.Get("output"))
		}
		return text
	default:
		text := prefix + " is " + stringValue(run.Get("status")) + "."
		if message := stringValue(run.Get("error")); message != "" {
			text += " " + message
		}
		return text + waited
	}
}
