package conversations

import (
	"fmt"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The existing job/conversation writer merges delivery into the latest message.
// Prepared attachments never carry a replacement transcript or another store.
func (a *autonomyRequest) toolDelivery(jobs *jobStore) (*Object, error) {
	q := a.q
	job, err := jobs.metadata(str(q.Get("id")))
	if err != nil {
		return nil, err
	}
	if job == nil {
		return nil, jobStorage("Tool result owner is unavailable; restore its accepted work before retrying")
	}
	owner := obj(job.Get("owner"))
	if q.Get("userId") != owner.Get("userId") {
		return nil, fmt.Errorf("Tool result belongs to its original user")
	}
	if q.Has("owner") && !j.DeepEqual(owner, q.Get("owner")) {
		return nil, jobStorage("Tool result origin changed; preserve its accepted output before retrying")
	}
	session := str(owner.Get("sessionId"))
	result := New("job", job, "updated", false)
	if !jobTerminal(job) {
		return result.Merge(New("pending", true)), nil
	}
	if session == "" || !truth(owner.Get("messageId")) {
		return result.Merge(New("unbound", true)), nil
	}
	directory := str(q.Get("directory"))
	row, err := a.stateRead(directory, session)
	if err != nil {
		return nil, err
	}
	chat := obj(clone(row.Get("chat")))
	message := messageByID(chat, owner.Get("messageId"))
	if message == nil {
		return result.Merge(New("removed", true)), a.stateConfirm(directory, row)
	}
	if err := deletionAdmission(a.guard, directory, session); err != nil {
		return nil, err
	}
	content := queueContent(message.Get("content"))
	parts := arr(content.Get("parts"))
	has := func(kind string) bool {
		return slices.ContainsFunc(parts, func(v any) bool { return obj(v).Get("type") == kind && obj(v).Get("id") == job.Get("callId") })
	}
	result.Merge(New("content", content, "hasCall", has("tool_call"), "published", has("tool_result")))
	if q.Get("command") == "delivery-target" {
		return result, nil
	}
	if q.Get("command") == "delivery-resume" {
		if job.Get("status") == "cancelled" {
			return result, nil
		}
		queue, err := queueRows(chat)
		if err != nil {
			return nil, stateStorage(err)
		}
		for _, queued := range queue {
			options, err := Decode([]byte(str(queued.Get("options"))))
			if err != nil {
				return nil, stateStorage(fmt.Errorf("Queued continuation is unreadable; recovery will retry"))
			}
			if queued.Get("run_id") != owner.Get("runId") && slices.Contains(arr(obj(options).Get("resumeJobIds")), job.Get("id")) {
				return result, nil
			}
		}
		if !q.Has("history") {
			return result.Merge(New("needsHistory", true)), nil
		}
		run := obj(q.Get("history"))
		if q.Get("history") != nil && (run == nil || run.Get("id") != owner.Get("runId")) {
			return nil, jobStorage("Originating run history changed; recovery will retry")
		}
		if run.Get("status") == "interrupted" || run.Get("status") == "error" {
			_, err = jobs.run("enqueueResume", []any{job.Get("id")})
		}
		return result, err
	}
	if has("tool_result") {
		return result, a.stateConfirm(directory, row)
	}
	// Removing the observed call during attachment preparation supersedes it.
	if q.Get("hasCall") == true && !has("tool_call") {
		return result.Merge(New("removed", true)), a.stateConfirm(directory, row)
	}
	if !slices.ContainsFunc(arr(q.Get("parts")), func(value any) bool {
		part := obj(value)
		return part.Get("type") == "tool_result" && part.Get("id") == job.Get("callId") && isString(part.Get("result"))
	}) {
		return nil, jobStorage("Prepared tool result is unavailable; retain its accepted output before retrying")
	}
	for _, value := range arr(q.Get("parts")) {
		part := obj(value)
		if part.Get("type") == "image" || part.Get("type") == "audio" || part.Get("type") == "video" {
			if slices.ContainsFunc(parts, func(v any) bool { return ToolAttachmentMatches(obj(v), part) }) {
				continue
			}
		}
		parts = append(parts, part)
	}
	message.Set("content", queueContent(content.Copy().Merge(New("parts", parts))))
	obj(chat.Get("metadata")).Set("updated_at", q.Get("now"))
	if err := a.toolResultSave(directory, row, chat); err != nil {
		return nil, err
	}
	return result.Merge(New("updated", true, "published", true)), nil
}

// ToolAttachmentMatches shares the existing wildcard reference matching rule
// with Core's media preparation, without owning or reading any media catalogue.
func ToolAttachmentMatches(existing, incoming *Object) bool {
	kind := existing.Get("type")
	if kind != "image" && kind != "audio" && kind != "video" || existing.Get("assetId") != incoming.Get("assetId") {
		return false
	}
	return (!incoming.Has("filename") || existing.Has("filename") && existing.Get("filename") == incoming.Get("filename")) && (!incoming.Has("alt") || existing.Has("alt") && existing.Get("alt") == incoming.Get("alt"))
}
