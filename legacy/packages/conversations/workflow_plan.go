package conversations

import (
	"errors"
	"slices"
)

func workflowProgress(id string, spec *Object, rows []any) *Object {
	completed, running := 0, 0
	for _, value := range rows {
		row := obj(value)
		if jobTerminal(row) && !truth(obj(obj(row.Get("result")).Get("data")).Get("skipped")) {
			completed++
		}
		if row.Get("status") == "running" {
			running++
		}
	}
	progress := New("completed", completed, "running", running)
	if spec.Get("kind") == "foreach" {
		progress.Set("total", spec.Get("limit"))
	}
	progress.Set("limit", spec.Get("limit"))
	return New("ok", true, "text", "Workflow is running.", "data", New("workflow_id", id, "progress", progress))
}
func (s *jobStore) workflowDefinition(id string, errors *Object) (*Object, *Object, error) {
	job, err := s.metadata(id)
	if err != nil {
		return nil, nil, err
	}
	if job == nil {
		return nil, nil, jobStorage("Workflow job unavailable; recovery will retry")
	}
	if jobTerminal(job) {
		return job, nil, nil
	}
	args, err := s.arguments(id)
	if err != nil {
		return nil, nil, err
	}
	value, err := workflowCalculate("parse", New("name", job.Get("name"), "args", args, "errors", errors))
	return job, obj(value), err
}

// The job owner plans and records iterations beside their accepted children.
// Core supplies live run identities and activates the existing execution queue.
func (s *jobStore) workflowPlan(q *Object) (any, error) {
	id := str(q.Get("id"))
	job, spec, err := s.workflowDefinition(id, obj(q.Get("errors")))
	if err != nil {
		return nil, &JobStorageError{err}
	}
	if q.Has("userId") && obj(job.Get("owner")).Get("userId") != q.Get("userId") {
		return nil, jobStorage("Workflow belongs to another account")
	}
	if jobTerminal(job) {
		result, err := s.result(id)
		if err != nil {
			return nil, err
		}
		if result == nil {
			return nil, jobStorage("Completed workflow result is unavailable; recovery will retry")
		}
		return New("result", result), nil
	}
	rows, err := s.workflowRows(id, 0, -1, false)
	if err != nil {
		return nil, err
	}
	for index, value := range rows {
		if num(obj(value).Get("index")) != float64(index) || float64(index) >= num(spec.Get("limit")) {
			return nil, jobStorage("Workflow iteration sequence is incomplete; restore its saved checkpoints")
		}
	}
	wake, changed := false, false
	for _, value := range rows {
		row := obj(value)
		if jobTerminal(row) {
			if err = s.workflowAcknowledge(row); err != nil {
				return nil, err
			}
		}
		if row.Get("status") != "running" {
			continue
		}
		var result *Object
		var status string
		if truth(row.Get("childId")) {
			child, failure := s.get(str(row.Get("childId")))
			if failure != nil {
				return nil, failure
			}
			if child == nil || obj(child.Get("owner")).Get("parentJobId") != job.Get("id") || obj(child.Get("owner")).Get("parentIteration") != row.Get("index") {
				return nil, jobStorage("Iteration job is unavailable; recovery will retry")
			}
			if jobTerminal(child) {
				status, result = str(child.Get("status")), obj(child.Get("result"))
				if result == nil {
					return nil, jobStorage("Iteration result is unavailable; recovery will retry")
				}
			}
		} else {
			status, result, err = s.workflowAgentResult(job, row, arr(q.Get("running")))
			if err != nil {
				return nil, err
			}
			// A lost admission reply must still activate the accepted queue on replay.
			wake = wake || result == nil
		}
		if result != nil {
			if err = s.workflowFinish(id, row.Get("index"), status, result); err != nil {
				return nil, err
			}
			if err = s.workflowAcknowledge(row); err != nil {
				return nil, err
			}
		}
	}
	rows, err = s.workflowRows(id, 0, -1, false)
	if err != nil {
		return nil, err
	}
	completed, failures, active := []any{}, []any{}, []any{}
	for _, value := range rows {
		row := obj(value)
		if jobTerminal(row) && !truth(obj(obj(row.Get("result")).Get("data")).Get("skipped")) {
			completed = append(completed, row)
			if row.Get("status") != "succeeded" {
				failures = append(failures, row)
			}
		}
		if row.Get("status") == "running" {
			active = append(active, row)
		}
	}
	var last *Object
	if len(completed) > 0 {
		last = obj(completed[len(completed)-1])
	}
	met := false
	if last.Get("result") != nil && last.Get("status") == "succeeded" {
		value, failure := workflowCalculate("condition", New("spec", spec, "result", last.Get("result")))
		if failure != nil {
			return New("result", New("ok", false, "text", failure.Error(), "data", New("job_id", id, "completed", len(completed)))), nil
		}
		met = truth(value)
	}
	cancelled := truth(job.Get("cancelRequested"))
	stopped := cancelled || (spec.Get("onError") == "stop" && len(failures) > 0) || met
	if stopped {
		for _, value := range rows {
			row := obj(value)
			if row.Get("status") == "queued" {
				if err = s.workflowFinish(id, row.Get("index"), "cancelled", New("ok", false, "text", "Iteration was not started because the loop stopped.", "data", New("skipped", true))); err != nil {
					return nil, err
				}
			}
		}
	}
	if len(active) == 0 && (stopped || float64(len(completed)) >= num(spec.Get("limit"))) {
		return New("result", workflowCompletion(job, spec, rows, completed, failures, met)), nil
	}
	if spec.Get("kind") == "magi" && len(completed) == len(workflowReviewers) && len(active) == 0 {
		votes := workflowMagi(workflowResults(rows))
		if !truth(votes.Get("ok")) {
			return New("result", votes), nil
		}
	}
	if !stopped && (len(active) > 0 || last == nil || s.files.now >= num(last.Get("updatedAt"))+num(spec.Get("intervalMs"))) {
		for {
			unfinished := 0
			for _, value := range rows {
				if !jobTerminal(obj(value)) {
					unfinished++
				}
			}
			if float64(unfinished) >= num(spec.Get("concurrency")) || float64(len(rows)) >= num(spec.Get("limit")) {
				break
			}
			if err = s.workflowEnsure(id, float64(len(rows))); err != nil {
				return nil, err
			}
			row, failure := s.workflowIteration(id, float64(len(rows)))
			if failure != nil {
				return nil, failure
			}
			row.Del("hasResult")
			row.Del("resultPreview")
			row.Set("result", nil)
			rows = append(rows, row)
		}
		for _, value := range rows {
			row := obj(value)
			if row.Get("status") != "queued" {
				continue
			}
			context := New("item", nil, "index", row.Get("index"), "previous", nil)
			index := int(num(row.Get("index")))
			if spec.Get("kind") == "foreach" || spec.Get("kind") == "magi" {
				context.Set("item", arr(spec.Get("items"))[index])
			}
			if num(spec.Get("concurrency")) == 1 && index > 0 {
				context.Set("previous", obj(rows[index-1]).Get("result"))
			}
			body := obj(spec.Get("body"))
			if body.Has("tool") {
				err = s.workflowAdmitTool(job, spec, row, context, obj(q.Get("policies")), rows)
			} else {
				err = s.workflowAdmitAgent(job, body, row, context)
				wake = wake || err == nil
				changed = changed || err == nil
			}
			if err != nil {
				var storage *JobStorageError
				if errors.As(err, &storage) {
					return nil, err
				}
				if err = s.workflowFinish(id, row.Get("index"), "failed", New("ok", false, "text", err.Error())); err != nil {
					return nil, err
				}
				if spec.Get("onError") == "stop" {
					break
				}
			}
		}
	}
	rows, err = s.workflowRows(id, 0, -1, false)
	if err != nil {
		return nil, err
	}
	if _, err = s.run("progress", []any{id, workflowProgress(id, spec, rows)}); err != nil {
		return nil, err
	}
	return New("result", nil, "wake", wake, "changed", changed), nil
}

func workflowResults(rows []any) []any {
	results := []any{}
	for _, row := range rows {
		results = append(results, obj(row).Get("result"))
	}
	return results
}
func workflowCompletion(job, spec *Object, rows, completed, failures []any, met bool) *Object {
	cancelled := truth(job.Get("cancelRequested"))
	if spec.Get("kind") == "magi" {
		if cancelled {
			return New("ok", false, "text", "MAGI review cancelled.", "data", New("cancelled", true))
		}
		return workflowReviewedMagi(workflowResults(rows))
	}
	if spec.Get("kind") == "agent" {
		if len(completed) > 0 && obj(completed[0]).Get("result") != nil {
			return obj(obj(completed[0]).Get("result"))
		}
		return New("ok", false, "text", "Agent cancelled.", "data", New("cancelled", true))
	}
	exhausted := spec.Has("until") && !met && !cancelled && float64(len(completed)) >= num(spec.Get("limit"))
	text := "Loop completed."
	switch {
	case cancelled:
		text = "Loop cancelled."
	case exhausted:
		text = "Iteration limit reached without satisfying until."
	case len(failures) > 0:
		text = "Loop completed with unsuccessful iterations."
	}
	result := New("ok", !cancelled && len(failures) == 0 && !exhausted)
	result.Merge(workflowOutputs(workflowResults(completed)))
	result.Set("text", text)
	data := New("job_id", job.Get("id"), "completed", len(completed))
	if spec.Get("kind") == "foreach" {
		data.Set("total", spec.Get("limit"))
	}
	data.Set("failed", len(failures))
	data.Set("condition_met", met)
	data.Set("cancelled", cancelled)
	data.Set("outcomeUnknown", slices.ContainsFunc(failures, func(v any) bool { return obj(v).Get("status") == "unknown" }))
	results := []any{}
	for _, value := range completed {
		row := obj(value)
		results = append(results, New("index", row.Get("index"), "status", row.Get("status"), "result", row.Get("result")))
	}
	data.Set("results", results)
	result.Set("data", data)
	return result
}
func (s *jobStore) workflowAdmitTool(job, spec, row, context, policies *Object, rows []any) error {
	body := obj(spec.Get("body"))
	value, err := workflowCalculate("substitute", New("value", body.Get("args"), "context", context))
	if err != nil {
		return err
	}
	args := obj(value)
	if spec.Get("kind") == "magi" && int(num(row.Get("index"))) == len(workflowReviewers) {
		reviews := []any{}
		for index, agent := range workflowReviewers {
			reviews = append(reviews, New("agent", agent, "response", obj(obj(rows[index]).Get("result")).Get("text")))
		}
		args.Set("prompt", string(Encode(New("reviews", reviews))))
	}
	value, err = workflowCalculate("split-execution", New("args", value))
	if err != nil {
		return err
	}
	args, options := obj(obj(value).Get("args")), obj(obj(value).Get("options"))
	if body.Get("tool") == "tool_job_wait" || body.Get("tool") == "tool_job_cancel" {
		if err = s.assertNotAncestor(str(job.Get("id")), args.Get("job_id")); err != nil {
			return err
		}
	}
	owner := obj(job.Get("owner")).Copy()
	owner.Set("runId", job.Get("id"))
	owner.Del("messageId")
	owner.Set("parentJobId", job.Get("id"))
	owner.Set("parentIteration", row.Get("index"))
	dependencies := options.Get("depends_on")
	if dependencies == nil {
		dependencies = []any{}
	}
	child, err := s.create(New("name", body.Get("tool"), "args", args, "callId", "iteration:"+string(Encode(row.Get("index"))), "owner", owner, "resources", ExecutionResources(obj(policies.Get(str(body.Get("tool")))), str(owner.Get("userId"))), "dependencies", dependencies))
	if err != nil {
		return err
	}
	return s.workflowLink(str(job.Get("id")), row.Get("index"), New("childId", child.Get("id")))
}

func (s *jobStore) workflowStart(id string, errors *Object) (any, error) {
	if _, _, err := s.workflowDefinition(id, errors); err != nil {
		return nil, err
	}
	return New("ok", true, "text", "Workflow accepted.", "data", New("workflow_id", id, "progress", New("completed", 0))), nil
}
