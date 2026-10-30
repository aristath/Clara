package conversations

import "slices"

// Running JS handlers retain their abort controllers and resource leases across
// native worker restarts. Admission evaluates those leases against durable jobs.
func (s *jobStore) schedule(job, resources *Object) (bool, error) {
	dependencies := []*Object{}
	for _, id := range arr(job.Get("dependencies")) {
		dependency, err := s.metadata(str(id))
		if err != nil {
			return false, err
		}
		dependencies = append(dependencies, dependency)
	}
	for _, dependency := range dependencies {
		if dependency == nil || (jobTerminal(dependency) && dependency.Get("status") != "succeeded") {
			_, err := s.finish(str(job.Get("id")), "failed", New("ok", false, "text", "A prerequisite tool job did not succeed; this action was not executed."))
			return false, err
		}
	}
	for _, dependency := range dependencies {
		if dependency.Get("status") != "succeeded" {
			return false, nil
		}
	}
	if job.Get("status") != "queued" {
		return true, nil
	}
	blocked := false
	for _, key := range arr(job.Get("resources")) {
		blocked = blocked || resources.Has(str(key))
	}
	if blocked {
		parent := str(obj(job.Get("owner")).Get("parentJobId"))
		blockedByAncestor := false
		for parent != "" {
			ancestor, err := s.metadata(parent)
			if err != nil {
				return false, err
			}
			if ancestor == nil {
				break
			}
			for _, key := range arr(job.Get("resources")) {
				blockedByAncestor = blockedByAncestor || resources.Get(str(key)) == ancestor.Get("id")
			}
			parent = str(obj(ancestor.Get("owner")).Get("parentJobId"))
		}
		if blockedByAncestor {
			_, err := s.finish(str(job.Get("id")), "failed", New("ok", false, "text", "An ancestor job holds a resource required by this tool; executing it here would deadlock."))
			return false, err
		}
		return false, nil
	}
	return s.change(str(job.Get("id")), func(row *Object) bool {
		if row.Get("status") != "queued" {
			return false
		}
		row.Set("status", "running")
		row.Set("updatedAt", s.files.now)
		return true
	}, nil)
}
func jobResultStatus(result *Object, cancelRequested bool) string {
	data := obj(result.Get("data"))
	if truth(data.Get("outcomeUnknown")) {
		return "unknown"
	}
	if truth(result.Get("ok")) {
		return "succeeded"
	}
	cancelled := func(v any) bool {
		item := obj(v)
		return item.Get("status") == "cancelled" || item.Get("status") == "canceled" || (item.Get("status") == "denied" && item.Get("completed_by") == "core:tool_job_cancel")
	}
	cancellation := data.Get("cancelled") == true || data.Get("reason") == "cancelled" || cancelled(data.Get("command"))
	if outcomes, ok := data.Get("outcomes").([]any); ok {
		anyCancelled, all := false, true
		for _, item := range outcomes {
			c := cancelled(item)
			anyCancelled = anyCancelled || c
			all = all && (c || slices.Contains([]string{"executed", "done", "completed", "succeeded"}, propertyString(obj(item), "status")))
		}
		cancellation = cancellation || (anyCancelled && all)
	}
	if cancelRequested && cancellation {
		return "cancelled"
	}
	return "failed"
}
