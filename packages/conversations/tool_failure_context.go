package conversations

import (
	"math"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Only selected durable events enter model context; their existing claims and
// acknowledgements remain authoritative. No result bodies are copied here.
func (s *jobStore) failureContext(q *Object) (*Object, error) {
	empty := New("ids", []any{}, "messages", []any{})
	session, run := str(q.Get("sessionId")), str(q.Get("runId"))
	if session == "" {
		return empty, nil
	}
	events, err := s.updateEvents("claimFailures", []any{session, run, q.Get("ids")})
	if err != nil {
		return nil, err
	}
	claimed := arr(events)
	if truth(q.Get("recovering")) {
		rows, err := s.eventJobs()
		if err != nil {
			return nil, err
		}
		// A lost claim reply must not hide events already accepted by this run.
		for _, value := range rows {
			event := obj(obj(value).Get("event"))
			if event.Get("status") != "running" || event.Get("runId") != run || event.Get("sessionId") != session || q.Has("ids") && !slices.Contains(arr(q.Get("ids")), event.Get("id")) {
				continue
			}
			if !slices.ContainsFunc(claimed, func(v any) bool { return obj(v).Get("id") == event.Get("id") }) {
				claimed = append(claimed, event)
			}
		}
		slices.SortStableFunc(claimed, func(a, b any) int { return cmpJobNumber(num(obj(a).Get("id")), num(obj(b).Get("id"))) })
	}
	if len(claimed) == 0 {
		return empty, nil
	}
	ids, outcomes := []any{}, []any{}
	for _, value := range claimed {
		event := obj(value)
		job, err := s.files.get(str(event.Get("jobId")))
		if err != nil {
			return nil, err
		}
		if job == nil {
			return nil, jobStorage("Background outcome is unavailable; restore its accepted work before retrying")
		}
		args := New()
		if job.Get("name") == completionNotice {
			args, err = s.arguments(str(job.Get("id")))
			if err != nil {
				return nil, err
			}
			if args == nil {
				return nil, jobStorage("Background outcome arguments are unavailable; recovery will retry")
			}
		}
		summary := obj(job.Get("summary"))
		outcomes = append(outcomes, New("tool", fallback(args.Get("tool"), job.Get("name")), "status", fallback(args.Get("status"), job.Get("status")), "message", fallback(args.Get("message"), fallback(summary.Get("outcomePreview"), "See the result in the conversation.")), "originating_message_id", obj(job.Get("owner")).Get("messageId")))
		ids = append(ids, event.Get("id"))
	}
	budget := 12000.0
	if q.Has("budget") {
		budget = num(q.Get("budget"))
	}
	text, limit := string(Encode(outcomes)), math.Max(256, budget-256)
	if math.IsNaN(limit) {
		limit = 0
	}
	text = "Background work has finished. Its outputs belong to the conversation and media library. Continue from the saved outputs.\n" + sliceUTF16(text, 0, int(math.Min(float64(len(j.CodeUnits(text))), limit)))
	return New("ids", ids, "jobIds", []any{}, "messages", []any{New("role", "system", "name", "clara_runtime", "content", text)}), nil
}
