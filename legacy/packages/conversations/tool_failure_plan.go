package conversations

import (
	"fmt"
	"slices"
)

// Live facts come from Core's exact-run owner. The conversation/job owner reads
// canonical history and queues itself; an unavailable observation is not absence.
func (a *autonomyRequest) toolFailurePlan(jobs *jobStore) (any, error) {
	q := a.q
	events, err := jobs.failures(str(q.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	origins, active := []any{}, []any{}
	originSeen := map[string]bool{}
	metadata := map[string]*Object{}
	for _, value := range events {
		event := obj(value)
		job, err := jobs.metadata(str(event.Get("jobId")))
		if err != nil {
			return nil, err
		}
		if job == nil {
			return nil, jobStorage("Background outcome owner is unavailable; recovery will retry")
		}
		owner := obj(job.Get("owner"))
		metadata[str(event.Get("jobId"))] = job
		if owner.Get("userId") != q.Get("userId") || owner.Get("sessionId") != event.Get("sessionId") {
			return nil, fmt.Errorf("Background outcome belongs to its original user and session")
		}
		session, id := str(event.Get("sessionId")), str(owner.Get("runId"))
		origin := New("userId", owner.Get("userId"), "sessionId", session, "runId", id)
		if q.Get("command") == "failure-origins" {
			key := string(Encode(origin))
			if !originSeen[key] {
				origins = append(origins, origin)
				originSeen[key] = true
			}
			continue
		}
		observed := id == ""
		var live, history *Object
		for _, value := range arr(q.Get("live")) {
			fact := obj(value)
			if fact.Get("userId") == origin.Get("userId") && fact.Get("sessionId") == session && fact.Get("runId") == id {
				observed, live = fact.Has("history"), obj(fact.Get("run"))
				history = obj(fact.Get("history"))
				if fact.Get("history") != nil && (history == nil || history.Get("id") != id) {
					return nil, jobStorage("Originating run history changed; recovery will retry")
				}
				break
			}
		}
		if !observed {
			return nil, jobStorage("Exact originating run is unavailable; recovery will retry")
		}
		row, err := a.stateRead(str(q.Get("directory")), session)
		if err != nil {
			return nil, err
		}

		if live.Get("status") == "cancelled" || history.Get("status") == "cancelled" || row == nil {
			if _, err := jobs.updateEvents("dismissFailure", []any{event.Get("id")}); err != nil {
				return nil, err
			}
			continue
		}
		active = append(active, event)
	}
	if q.Get("command") == "failure-origins" {
		return origins, nil
	}
	if q.Get("command") == "failure-active" {
		return active, nil
	}
	if !q.Has("runningSessions") {
		return nil, jobStorage("Live chat admission is unavailable; recovery will retry")
	}
	plans, seen := []any{}, map[string]bool{}
	for _, value := range active {
		event := obj(value)
		session := str(event.Get("sessionId"))
		if seen[session] || slices.Contains(arr(q.Get("runningSessions")), any(session)) {
			continue
		}
		seen[session] = true
		row, err := a.stateRead(str(q.Get("directory")), session)
		if err != nil {
			return nil, err
		}
		chat := obj(row.Get("chat"))
		meta := obj(chat.Get("metadata"))
		if chat == nil || truth(meta.Get("archived_at")) {
			continue
		}
		locked, err := a.privacyLocked(meta, str(q.Get("userId")), str(q.Get("directory")), arr(q.Get("unlocked")))
		if err != nil {
			return nil, err
		}
		if locked {
			continue
		}
		queue, err := queueRows(chat)
		if err != nil {
			return nil, stateStorage(err)
		}
		if slices.ContainsFunc(queue, func(row *Object) bool { return row.Get("status") == "queued" || row.Get("status") == "running" }) {
			continue
		}
		job := metadata[str(event.Get("jobId"))]
		context := obj(obj(job.Get("owner")).Get("continuation"))
		if context == nil {
			context = New()
		}
		ids := []any{}
		for _, value := range active {
			match := obj(value)
			if match.Get("sessionId") != session {
				continue
			}
			job := metadata[str(match.Get("jobId"))]
			other := obj(obj(job.Get("owner")).Get("continuation"))
			if other == nil {
				other = New()
			}
			if string(Encode(other)) == string(Encode(context)) {
				ids = append(ids, match.Get("id"))
			}
		}
		plans = append(plans, context.Copy().Merge(New("sessionId", session, "messages", []any{}, "toolFailureIds", ids)))
	}
	return plans, nil
}
