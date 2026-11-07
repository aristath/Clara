package domains

import (
	"context"
	"errors"
	"fmt"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginJobTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "job-control")
	return h.jobToolStep(ctx, q)
}

func (h *Handler) jobToolStep(ctx context.Context, q *j.Object) *j.Object {
	failure := func(err error) *j.Object {
		var storage *conversations.JobStorageError
		if errors.As(err, &storage) || errors.Is(err, conversations.ErrJobDetached) {
			return h.retainToolReply(ctx, q, j.New("error", err.Error(), "storage", true, "retryable", true, "next", q, "delay", 250))
		}
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	name := stringValue(q.Get("op"))
	args := objectValue(q.Get("args"))
	var seconds any
	var err error
	if name == "tool_job_wait" {
		seconds, err = h.toolNumber(args, "timeout_seconds")
		if err != nil {
			return failure(err)
		}
		if seconds != nil && seconds.(float64) < 0 {
			return failure(errors.New("timeout_seconds must be nonnegative"))
		}
	}
	id, err := h.toolString(args, "job_id", true)
	if err != nil {
		return failure(err)
	}
	x, err := h.executionOwner(ctx, q)
	if err != nil {
		return failure(err)
	}
	if q.Get("stage") == "job-control" {
		user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
		var job *j.Object
		if name == "tool_job_status" {
			var value any
			value, err = x.jobCall(user, "get", id)
			job = objectValue(value)
			if err == nil && (job == nil || jobUser(job) != user) {
				err = errors.New("Tool job not found")
			}
		} else {
			var profile *conversations.JobExecutor
			profile, err = x.profile(user)
			if err == nil {
				if name == "tool_job_cancel" {
					job, err = profile.Cancel(ctx, id)
				} else {
					value, readErr := x.jobCall(user, "getMetadata", id)
					metadata := objectValue(value)
					if readErr != nil {
						return failure(readErr)
					}
					if metadata == nil || jobUser(metadata) != user {
						return failure(errors.New("Tool job not found"))
					}
					if seconds == float64(0) && !executionTerminal(metadata) {
						return failure(errors.New("Tool job is still running; waiting timed out. Do not submit a duplicate."))
					}
					waiting := ctx
					var cancel context.CancelFunc
					// Beyond the native clock's range, waiting is effectively unbounded.
					if seconds != nil && seconds.(float64) > 0 && seconds.(float64) < float64(1<<63-1)/float64(time.Second) {
						waiting, cancel = context.WithTimeout(ctx, time.Duration(seconds.(float64)*float64(time.Second)))
						defer cancel()
					}
					job, err = profile.Wait(waiting, id)
				}
			}
		}
		if err != nil {
			return failure(err)
		}
		q.Merge(j.New("stage", "job-control-result", "jobControlReply", job))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	job := objectValue(q.Get("jobControlReply"))
	result := objectValue(job.Get("result"))
	data := j.New("job_id", job.Get("id"), "status", job.Get("status"))
	if name == "tool_job_status" {
		reference := "job:" + stringValue(job.Get("id"))
		data.Merge(j.New("name", job.Get("name"), "result_id", reference+":result", "record_id", reference+":record", "arguments_id", reference+":arguments"))
		if job.Has("result") {
			if result != nil && objectValue(q.Get("context")).Get("modelFacing") == true {
				if projected := chatcontext.ProjectToolResult(result, reference+":result", 6000); projected != nil {
					result = projected
				}
			}
			data.Set("result", result)
		}
		return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Tool job is %s.", job.Get("status")), "data", data)))
	}
	if name == "tool_job_wait" && result == nil {
		result = j.New("ok", false, "text", fmt.Sprintf("Tool job %s.", job.Get("status")))
	}
	if result != nil && objectValue(q.Get("context")).Get("modelFacing") == true {
		result = x.jobToolOutput(q, id, result)
	}
	if name == "tool_job_wait" {
		return h.retainToolReply(ctx, q, j.New("result", result))
	}
	data.Set("result", result)
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Tool job is %s. Cancellation does not undo completed external actions.", job.Get("status")), "data", data)))
}

func (x *executionRuntime) jobToolOutput(q *j.Object, id string, result *j.Object) *j.Object {
	data := objectValue(q.Get("context"))
	call := data.Get("invocationId")
	if call == nil {
		call = id
	}
	serialized := string(j.Encode(result))
	input := j.New("toolCallId", call, "result", serialized, "maxContextBytes", 6000)
	for _, field := range []string{"sessionId", "messageId"} {
		if data.Has(field) {
			input.Set(field, data.Get(field))
		}
	}
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	now := float64(time.Now().UnixMilli())
	x.resultCleanupMu.Lock()
	cleanupDue := now-x.resultCleanups[user] >= float64((24*time.Hour)/time.Millisecond)
	x.resultCleanupMu.Unlock()
	fields := j.New("command", "materialize", "directory", q.Get("directory"), "userId", user, "input", input, "now", now, "queueDirectory", q.Get("directory"), "cleanupDue", cleanupDue)
	value, err := x.jobCall(user, "toolContext", fields)
	if err == nil && objectValue(value).Get("cleaned") == true {
		x.resultCleanupMu.Lock()
		if x.resultCleanups == nil {
			x.resultCleanups = map[string]float64{}
		}
		x.resultCleanups[user] = now
		x.resultCleanupMu.Unlock()
	}
	if err == nil && objectValue(value).Get("kind") == "stored" {
		record := objectValue(objectValue(value).Get("record"))
		projected := chatcontext.ProjectToolResult(result, stringValue(record.Get("id")), 6000)
		if projected == nil {
			projected = result.Copy()
		}
		projected.Set("resultId", record.Get("id"))
		for _, field := range []string{"attachments", "artifacts"} {
			if result.Has(field) {
				projected.Set(field, result.Get(field))
			}
		}
		return projected
	}
	if len(j.UTF8(serialized)) <= 6000 {
		return result
	}
	bounded := j.New("ok", result.Get("ok"), "text", chatcontext.BoundedResult(serialized, nil, 6000))
	for _, field := range []string{"attachments", "artifacts"} {
		if result.Has(field) {
			bounded.Set(field, result.Get(field))
		}
	}
	return bounded
}
