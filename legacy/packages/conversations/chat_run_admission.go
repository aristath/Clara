package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Failure continuations are admitted from the still-queued canonical events,
// not from an earlier scheduler plan. This runs inside the existing writer.
func (a *autonomyRequest) toolFailureAdmission(chat *Object) (bool, error) {
	q := a.q
	ids := map[float64]bool{}
	for _, value := range arr(q.Get("toolFailureIds")) {
		if id := j.Number(value); followUpFinite(id) {
			ids[num(id)] = true
		}
	}
	if len(ids) == 0 {
		return false, nil
	}
	live, ok := q.Get("liveRuns").([]any)
	if !ok {
		return false, stateStorage(fmt.Errorf("Live origin observations are unavailable; the queued completion has been preserved"))
	}
	for _, actions := range actionMaps(chat) {
		for _, key := range actions.Keys() {
			job := obj(obj(actions.Get(key)).Get("meta"))
			event := obj(job.Get("event"))
			if !ids[num(j.Number(event.Get("id")))] || event.Get("status") != "queued" {
				continue
			}
			due := j.Number(event.Get("nextAttemptAt"))
			if !followUpFinite(due) {
				return false, stateStorage(fmt.Errorf("Queued completion %v has an unreadable retry time; its work has been preserved", event.Get("id")))
			}
			if num(due) > num(j.Number(q.Get("now"))) {
				continue
			}
			owner := obj(job.Get("owner"))
			if owner.Get("userId") != q.Get("userId") || owner.Get("sessionId") != q.Get("sessionId") || event.Get("sessionId") != q.Get("sessionId") {
				continue
			}
			origin := str(owner.Get("runId"))
			cancelled := false
			for _, value := range live {
				run := obj(value)
				if run.Get("id") == origin && run.Get("userId") == owner.Get("userId") && (run.Get("status") == "cancelled" || run.Get("aborted") == true && run.Get("shutdown") != true) {
					cancelled = true
					break
				}
			}
			if cancelled {
				continue
			}
			if origin != "" {
				previous := a.q
				a.q = q.Copy().Merge(New("id", origin, "sessionId", "", "includeInternal", true))
				value, err := a.chatRunRecords()
				a.q = previous
				if err != nil {
					return false, err
				}
				for _, record := range arr(value) {
					if obj(record).Get("status") == "cancelled" {
						cancelled = true
					}
				}
			}
			if !cancelled {
				return true, nil
			}
		}
	}
	return false, nil
}
