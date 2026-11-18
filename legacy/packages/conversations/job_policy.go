package conversations

import (
	"fmt"
	storage "github.com/aristath/go-storage"
	"math"
	"slices"
	"strings"
	"time"
)

const (
	jobPollDelay    = time.Second
	jobStorageDelay = 3 * time.Second
	jobWaitDelay    = 25 * time.Millisecond
	jobCleanupDelay = 30 * time.Second
)

func jobProfiles(input *Object) ([]any, error) {
	entries, err := storage.ReadDirectory(str(input.Get("directory")))
	if err != nil {
		return nil, err
	}
	users := append([]any{}, arr(input.Get("configured"))...)
	for _, entry := range entries {
		if entry.IsDir() && !slices.Contains(users, any(entry.Name())) {
			users = append(users, entry.Name())
		}
	}
	return users, nil
}

func jobMediaName(name any) bool {
	return slices.Contains([]any{"run_playbook", "generate_image", "edit_image", "generate_video", "image_render", "video_render"}, name)
}

func jobRuntimeRecovery(input, facts *Object) *Object {
	interrupted, reservations := []any{}, New()
	for index, value := range arr(input.Get("jobs")) {
		job := obj(value)
		class := jobPolicyClass(job, facts)
		if job.Get("status") == "pending" && truth(class.Get("hold")) {
			for _, resource := range arr(job.Get("resources")) {
				reservations.Set(str(resource), job.Get("id"))
			}
		}
		if job.Get("status") == "running" && !obj(input.Get("active")).Has(str(job.Get("id"))) {
			interrupted = append(interrupted, New("index", index, "resume", class.Get("resumable")))
		}
	}
	return New("interrupted", interrupted, "reservations", reservations)
}

func jobRuntimeError(input, facts *Object) *Object {
	job := obj(arr(input.Get("jobs"))[0])
	pending := job.Get("status") == "pending"
	if pending && truth(input.Get("aborted")) {
		return New("action", "keep")
	}
	class := jobPolicyClass(job, facts)
	if truth(input.Get("storage")) && (pending || truth(class.Get("resumable"))) {
		return New("action", "retry", "requeue", !pending, "retryAt", num(input.Get("now"))+float64(jobStorageDelay.Milliseconds()))
	}
	protected := jobMediaName(job.Get("name")) || slices.Contains(arr(facts.Get("songyaWrites")), job.Get("name"))
	if protected && truth(input.Get("shutdown")) && !truth(input.Get("cancelRequested")) {
		return New("action", "keep")
	}
	result := New("ok", false, "text", input.Get("message"))
	if partial := obj(input.Get("partial")); partial != nil {
		result = partial.Copy()
		result.Set("ok", false)
		if str(result.Get("text")) == "" {
			result.Set("text", input.Get("message"))
		}
	}
	data := obj(result.Get("data")).Copy()
	if truth(input.Get("outcomeUnknown")) {
		result.Set("data", data.Merge(New("outcomeUnknown", true)))
	} else if truth(input.Get("aborted")) {
		result.Set("data", data.Merge(New("cancelled", true)))
	}
	return New("action", "finish", "result", result, "status", jobResultStatus(result, truth(input.Get("aborted"))))
}

func jobRuntimeCancel(input *Object) (*Object, error) {
	job := obj(input.Get("job"))
	if job == nil {
		message := "Tool job not found"
		if input.Get("phase") == "after" {
			message = "Tool job is no longer pending"
		}
		return nil, fmt.Errorf("%s", message)
	}
	if input.Get("phase") != "after" {
		if jobTerminal(job) {
			return New("action", "done"), nil
		}
		if job.Get("name") == completionNotice {
			return New("action", "notice", "result", job.Copy().Merge(New("status", "cancelled", "result", New("ok", false, "text", "Pending continuation cancelled.")))), nil
		}
		return New("action", "cancel"), nil
	}
	late := []any{}
	if !jobTerminal(job) {
		for _, item := range arr(job.Get("external")) {
			found := false
			for _, previous := range arr(obj(input.Get("previous")).Get("external")) {
				found = found || obj(item).Get("kind") == obj(previous).Get("kind") && obj(item).Get("id") == obj(previous).Get("id")
			}
			if !found {
				late = append(late, item)
			}
		}
	}
	poll := !jobTerminal(job) && len(arr(job.Get("external"))) > 0 && truth(input.Get("canPoll"))
	return New("late", late, "poll", poll, "finish", !jobTerminal(job) && !poll), nil
}

// Core retains live registrations, leases and deadlines. A calculation receives
// their current snapshot and grants an ordinary-worker budget; a failed durable
// claim does not consume that budget. Canonical dependency/claim writes still
// belong to schedule, rather than to this repeatable calculation.
func jobRuntimePlan(input, facts *Object) *Object {
	active := obj(input.Get("active"))
	ordinary := 0.0
	for _, value := range active.Values() {
		if !truth(value) {
			ordinary++
		}
	}
	reservations, expired := New(), []any{}
	polls, now := obj(input.Get("polls")), num(input.Get("now"))
	for _, id := range polls.Keys() {
		if num(polls.Get(id)) <= now {
			expired = append(expired, id)
		}
	}
	ready := []any{}
	for index, value := range arr(input.Get("jobs")) {
		job := obj(value)
		class := jobPolicyClass(job, facts)
		if job.Get("status") == "pending" && truth(class.Get("hold")) {
			for _, resource := range arr(job.Get("resources")) {
				reservations.Set(str(resource), job.Get("id"))
			}
		}
		if job.Get("name") == completionNotice {
			continue
		}
		queued := job.Get("status") == "queued"
		if queued && truth(job.Get("cancelRequested")) {
			ready = append(ready, New("index", index, "cancel", true))
			continue
		}
		if active.Has(str(job.Get("id"))) {
			continue
		}
		if queued && (truth(facts.Get("initializing")) && len(arr(job.Get("resources"))) > 0) {
			continue
		}
		if num(polls.Get(str(job.Get("id")))) > now {
			continue
		}
		ready = append(ready, New("index", index, "coordinator", class.Get("coordinator")))
	}
	return New("slots", math.Max(0, math.Ceil(num(input.Get("concurrency"))-ordinary)), "ready", ready,
		"reservations", reservations, "expired", expired)
}

// Registries are supplied by the existing tool/memory owners. Policy does not
// keep another catalog or retain grants between calculations.
func jobPolicyClass(job, facts *Object) *Object {
	name := job.Get("name")
	workflow := slices.Contains(arr(facts.Get("workflows")), name)
	songya := slices.Contains(arr(facts.Get("songyaWrites")), name)
	renderer := name == "image_render" || name == "video_render"
	media := jobMediaName(name)
	hold := false
	for _, item := range arr(job.Get("external")) {
		external := obj(item)
		hold = hold || external.Get("kind") == "video" && !truth(obj(external.Get("metadata")).Get("receipt"))
	}
	return New(
		"coordinator", media && !renderer || workflow || slices.Contains([]any{"propose_identity_edit", "tool_job_wait", "tool_job_cancel"}, name),
		"resumable", media || workflow || name == "spawn_agent" || songya,
		"hold", hold,
	)
}

func normalizeJobOutcome(raw any) *Object {
	result := obj(raw)
	if value, ok := raw.(string); ok {
		result = New("ok", !strings.HasPrefix(value, "Error:"), "text", value)
		if parsed, err := Decode([]byte(value)); err == nil && obj(parsed) != nil {
			result.Set("data", parsed)
		}
	}
	if !truth(result.Get("ok")) {
		return result
	}
	data := obj(result.Get("data"))
	failed := data.Get("ok") == false || data.Get("success") == false || isString(data.Get("error"))
	for _, item := range arr(data.Get("results")) {
		entry := obj(item)
		failed = failed || entry.Get("success") == false || entry.Get("ok") == false
	}
	if failed {
		return result.Copy().Merge(New("ok", false, "data", data.Copy().Merge(New("partialOutcome", true))))
	}
	return result
}

func externalJobHandles(job, result, facts *Object) []any {
	name, data := job.Get("name"), obj(result.Get("data"))
	if name == "image_render" && data.Get("pending") == true && isString(data.Get("image_job_id")) {
		return []any{New("kind", "image", "id", data.Get("image_job_id"))}
	}
	if name == "video_render" && isString(data.Get("video_job_id")) {
		return []any{New("kind", "video", "id", data.Get("video_job_id"))}
	}
	if slices.Contains(arr(facts.Get("workflows")), name) && data.Get("workflow_id") == job.Get("id") {
		return []any{New("kind", "workflow", "id", job.Get("id"))}
	}
	if name == "mcp__sentinel__ai_research_run" && isString(data.Get("request_id")) {
		return []any{New("kind", "sentinel_run", "id", data.Get("request_id"))}
	}
	handles := []any{}
	if name == "mcp__sentinel__task_runs_enqueue" {
		items, ok := data.Get("items").([]any)
		if !ok {
			items = []any{data.Get("item")}
		}
		for _, item := range items {
			if id := obj(item).Get("id"); isString(id) {
				handles = append(handles, New("kind", "sentinel_run", "id", id))
			}
		}
	}
	return handles
}

func jobPolicy(q *Object) (any, error) {
	input, facts := obj(q.Get("input")), obj(q.Get("facts"))
	switch str(q.Get("command")) {
	case "normalize":
		return normalizeJobOutcome(q.Get("input")), nil
	case "external":
		return externalJobHandles(obj(input.Get("job")), obj(input.Get("result")), facts), nil
	case "outcome":
		result := normalizeJobOutcome(input.Get("raw"))
		external := []any{}
		if truth(result.Get("ok")) {
			external = externalJobHandles(obj(input.Get("job")), result, facts)
		}
		return New("result", result, "external", external), nil
	case "classify":
		return jobPolicyClass(obj(input.Get("job")), facts), nil
	case "recover":
		return jobRuntimeRecovery(input, facts), nil
	case "error":
		return jobRuntimeError(input, facts), nil
	case "delays":
		return New("poll", jobPollDelay.Milliseconds(), "storage", jobStorageDelay.Milliseconds(), "wait", jobWaitDelay.Milliseconds(), "cleanup", jobCleanupDelay.Milliseconds()), nil
	case "profiles":
		return jobProfiles(input)
	case "cancel":
		return jobRuntimeCancel(input)
	}
	return nil, fmt.Errorf("Unknown job policy operation")
}
