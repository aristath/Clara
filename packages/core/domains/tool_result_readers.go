package domains

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginResultReader(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "result-reader")
	return h.resultReaderStep(ctx, q)
}

func (h *Handler) resultReaderStep(ctx context.Context, q *j.Object) *j.Object {
	failed := func(err error) *j.Object {
		var storage *conversations.JobStorageError
		if errors.As(err, &storage) || errors.Is(err, conversations.ErrJobDetached) {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	if q.Get("op") == "read_tool_result" {
		fields, err := h.resultReadFields(q)
		if err != nil {
			return failed(err)
		}
		id := stringValue(fields.Get("id"))
		if strings.HasPrefix(id, "job:") || strings.HasPrefix(id, "loop:") || strings.HasPrefix(id, "checkpoint:") {
			if _, err := h.sourceRoot(objectValue(q.Get("source"))); err != nil {
				return failed(conversations.JobStorageUnavailable(err.Error()))
			}
			value, err := h.jobCall(user, "toolContext", fields)
			if err != nil {
				return failed(err)
			}
			return h.retainToolReply(ctx, q, fileReply(value, nil))
		}
		reply := h.conversationToolCall(fields.Copy().Merge(j.New("action", "toolResults")))
		if reply.Get("storage") == true || stringValue(reply.Get("historyError")) != "" {
			return h.waitRequestTool(ctx, q, reply)
		}
		return h.retainToolReply(ctx, q, reply)
	}
	args := objectValue(q.Get("args"))
	id, err := h.toolString(args, "job_id", true)
	if err != nil {
		return failed(err)
	}
	if _, err := h.sourceRoot(objectValue(q.Get("source"))); err != nil {
		return failed(conversations.JobStorageUnavailable(err.Error()))
	}
	value, err := h.jobCall(user, "getMetadata", id)
	if err != nil {
		return failed(err)
	}
	job := objectValue(value)
	if job == nil || jobUser(job) != user {
		return failed(errors.New("Tool job not found"))
	}
	offset, limit, err := h.loopResultPaging(job, args)
	if err != nil {
		return failed(err)
	}
	fields := j.New("id", id, "command", "count")
	total, err := h.jobCall(user, "workflowStore", fields)
	if err != nil {
		return failed(err)
	}
	modelFacing := objectValue(q.Get("context")).Get("modelFacing") == true
	command := "list"
	if modelFacing {
		command = "contextPage"
	}
	rows, err := h.jobCall(user, "workflowStore", fields.Copy().Merge(j.New("command", command, "offset", offset, "limit", limit)))
	if err != nil {
		return failed(err)
	}
	return h.retainToolReply(ctx, q, fileReply(loopResultPage(job, values(rows), total, offset, modelFacing), nil))
}

func (h *Handler) resultReadFields(q *j.Object) (*j.Object, error) {
	data, args := objectValue(q.Get("context")), objectValue(q.Get("args"))
	session := j.Trim(stringValue(data.Get("sessionId")))
	if session == "" {
		return nil, errors.New("read_tool_result requires an active chat session")
	}
	id, err := h.toolString(args, "result_id", true)
	if err != nil {
		return nil, err
	}
	offset, err := toolPaging(args, "offset", 0, 0, 9007199254740991)
	if err != nil {
		return nil, err
	}
	maximum, err := toolPaging(args, "max_chars", 16000, 1, 16000)
	if err != nil {
		return nil, err
	}
	budget := 12000.0
	if data.Get("maxResultBytes") != nil {
		budget = contextNumber(data.Get("maxResultBytes"))
	}
	return j.New("command", "read", "directory", q.Get("directory"), "userId", objectValue(q.Get("toolInvocation")).Get("user"), "id", id, "sessionId", session, "offset", offset, "maximum", maximum, "budget", math.Max(4, budget-1024)), nil
}

func (h *Handler) loopResultPaging(job, args *j.Object) (float64, float64, error) {
	if job.Get("name") != "foreach" && job.Get("name") != "repeat" {
		return 0, 0, errors.New("job_id must identify a loop")
	}
	offset, err := h.toolNumber(args, "offset")
	if err != nil {
		return 0, 0, err
	}
	limit, err := h.toolNumber(args, "limit")
	if err != nil {
		return 0, 0, err
	}
	if offset == nil {
		offset = float64(0)
	}
	if limit == nil {
		limit = float64(20)
	}
	if !j.SafeInteger(offset) || offset.(float64) < 0 || !j.SafeInteger(limit) || limit.(float64) < 1 || limit.(float64) > 100 {
		return 0, 0, errors.New("Invalid result page")
	}
	return offset.(float64), limit.(float64), nil
}

func loopResultPage(job *j.Object, rows []any, total any, offset float64, modelFacing bool) *j.Object {
	iterations := make([]any, 0, len(rows))
	for _, value := range rows {
		row := objectValue(value).Copy()
		id := fmt.Sprintf("loop:%s:%s:result", job.Get("id"), j.String(row.Get("index")))
		row.Set("result_id", id)
		if result := objectValue(row.Get("result")); result != nil && modelFacing {
			if projected := chatcontext.ProjectToolResult(result, id, 1024); projected != nil {
				row.Set("result", projected)
			}
		}
		iterations = append(iterations, row)
	}
	for modelFacing && len(iterations) > 1 && len(j.UTF8(string(j.Encode(iterations)))) > 6000 {
		iterations = iterations[:len(iterations)-1]
	}
	var next any
	if end := offset + float64(len(iterations)); end < contextNumber(total) {
		next = end
	}
	return j.New("ok", true, "text", "Stored loop iterations.", "data", j.New("job_id", job.Get("id"), "status", job.Get("status"), "total", total, "offset", offset, "iterations", iterations, "next_offset", next))
}
