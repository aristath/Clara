package conversations

import (
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"slices"
)

// The host retains this exact pre-effect transition until its acknowledgement.
// The running row is the receipt; no extra file or durable claim registry exists.
func (s *jobStore) prepareSchedule(id string) (any, error) {
	row, err := s.files.get(id)
	if err != nil || row == nil {
		return nil, err
	}
	after := row.Copy()
	if row.Get("status") == "queued" {
		after.Set("status", "running")
		after.Set("updatedAt", s.files.now)
		after.Set("revision", num(row.Get("revision"))+1)
	}
	return New("before", row, "after", after), nil
}

// Running JS handlers retain their abort controllers and resource leases across
// native worker restarts. Admission evaluates those leases against durable jobs.
func (s *jobStore) schedule(job, resources, intent *Object) (bool, error) {
	if intent != nil && job.Get("status") == "queued" {
		before, after := obj(intent.Get("before")), obj(intent.Get("after"))
		expected := before.Copy().Merge(New("status", "running", "revision", num(before.Get("revision"))+1, "updatedAt", after.Get("updatedAt")))
		if before.Get("id") != job.Get("id") || before.Get("status") != "queued" || !j.DeepEqual(after, expected) || !jobInteger(after.Get("updatedAt")) {
			return false, fmt.Errorf("Invalid prepared action admission")
		}
	}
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
		if intent != nil {
			current, err := s.files.get(str(job.Get("id")))
			if err != nil {
				return false, err
			}
			if j.DeepEqual(current, intent.Get("after")) {
				return false, jobStorage("Accepted admission is waiting for its live resource lease")
			}
		}
		return false, nil
	}
	if intent != nil {
		current, err := s.files.get(str(job.Get("id")))
		if err != nil {
			return false, err
		}
		if current == nil {
			return false, jobStorage("Accepted action is unavailable")
		}
		if j.DeepEqual(current, intent.Get("after")) {
			path, err := s.files.standalone(str(job.Get("id")))
			if owner := str(obj(current.Get("owner")).Get("sessionId")); owner != "" {
				path, err = Path(s.files.chats, owner)
			}
			if err != nil {
				return false, err
			}
			return true, storage.ConfirmFileWrite(path)
		}
		if !j.DeepEqual(current, intent.Get("before")) {
			return false, nil
		}
		return true, s.files.commit(obj(intent.Get("after")), nil)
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
