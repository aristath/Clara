package conversations

import (
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (a *autonomyRequest) reuseToolJob(jobs *jobStore) (any, error) {
	q := a.q
	for _, value := range arr(q.Get("ids")) {
		id := str(value)
		job, err := jobs.metadata(id)
		if err != nil {
			return nil, err
		}
		if job == nil {
			return nil, jobStorage("Accepted job unavailable; restore its saved work before retrying")
		}
		owner := obj(job.Get("owner"))
		if owner.Get("sessionId") != q.Get("sessionId") || owner.Get("userId") != q.Get("userId") {
			return nil, fmt.Errorf("Accepted job does not belong to this conversation")
		}
		if job.Get("name") != q.Get("name") {
			continue
		}
		arguments, err := jobs.arguments(id)
		if err != nil {
			return nil, err
		}
		if !j.DeepEqual(arguments, q.Get("args")) {
			continue
		}
		status := str(job.Get("status"))
		if status == "unknown" {
			return New("ok", false, "text", "Accepted job "+id+" has an unknown outcome. Inspect the target before taking further action. This action was not resubmitted.", "resultId", "job:"+id+":result", "resultUpdatedAt", job.Get("updatedAt")), nil
		}
		if jobPending(job) {
			return New("ok", true, "text", "Accepted job "+id+" is "+status+"; use tool_job_wait or tool_job_status. This action was not resubmitted.", "data", New("job_id", id, "status", status), "resultId", "job:"+id+":result", "resultUpdatedAt", job.Get("updatedAt")), nil
		}
		result, err := jobs.result(id)
		if err != nil {
			return nil, err
		}
		if result == nil {
			result = New("ok", false, "text", "Accepted job "+id+" is "+status+".")
		}
		return j.Clone(result), nil
	}
	return nil, nil
}
