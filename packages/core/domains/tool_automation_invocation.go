package domains

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func automationToolRequest(input *j.Object) bool {
	if input == nil {
		return false
	}
	if input.Get("domain") == "automation-tool" {
		return true
	}
	if input.Get("domain") != "tool" {
		return false
	}
	switch input.Get("op") {
	case "automation_add", "automation_change", "automation_archive", "automation_query", "automation_history":
		return true
	}
	return false
}

func (h *Handler) automationNative(request *j.Object) (any, error) {
	request = request.Copy().Merge(j.New("domain", "automations", "calendarConfig", filepath.Join(h.appRoot, "data/calendar.json")))
	value, err := j.Decode(<-h.agenda.Dispatch(j.Encode(request)))
	if err != nil {
		return nil, err
	}
	reply := objectValue(objectValue(value).Get("value"))
	if failure := objectValue(reply.Get("error")); failure != nil {
		return nil, automationApplicationError{failure}
	}
	return reply.Get("value"), nil
}
func automationFailure(err error) *j.Object {
	if failure, ok := err.(automationApplicationError); ok {
		return j.New("error", failure.Error(), "code", failure.detail.Get("code"), "causes", failure.detail.Get("causes"))
	}
	return j.New("error", err.Error(), "code", "automation_domain")
}
func (h *Handler) retainAutomationTool(ctx context.Context, user string, next *j.Object, problem error) *j.Object {
	reply := j.New("next", next)
	if next.Get("toolInvocation") == nil {
		if err := h.rememberPublicWrite(context.WithoutCancel(ctx), user, next.Copy()); err != nil {
			problem = errors.Join(problem, err)
		}
	}
	if problem != nil {
		reply.Set("error", problem.Error())
		reply.Set("delay", 250)
	}
	return reply
}

// The existing file owner stages one mutation and returns its result/frame
// together. Publication repair never reruns application validation or allocation.
func (h *Handler) automationToolStep(ctx context.Context, user string, input *j.Object) *j.Object {
	if err := h.observeAgenda(input.Get("agenda")); err != nil {
		return fileReply(nil, err)
	}
	next := input.Copy()
	next.Set("domain", "automation-tool")
	op := strings.TrimPrefix(stringValue(next.Get("op")), "automation_")
	scope := objectValue(next.Get("scope"))
	if scope == nil {
		value, err := h.callback(ctx, "automationContext", user, j.New())
		if err != nil {
			return h.retainAutomationTool(ctx, user, next, err)
		}
		scope = objectValue(value)
		if stringValue(scope.Get("directory")) == "" || stringValue(scope.Get("handle")) == "" {
			return h.retainAutomationTool(ctx, user, next, fmt.Errorf("Automation runtime scope is unavailable"))
		}
		next.Set("scope", scope)
	}
	if !next.Has("savedValue") {
		request := j.New("op", op, "args", next.Get("args"), "scope", scope, "now", next.Get("now"), "prepareMutation", true)
		value, err := h.automationApplicationValue(user, request)
		if err != nil {
			var pathError *os.PathError
			failure, domain := err.(automationApplicationError)
			if errors.As(err, &pathError) || domain && failure.detail.Get("code") != "automation_domain" {
				return h.retainAutomationTool(ctx, user, next, err)
			}
			return automationFailure(err)
		}
		next.Set("savedValue", value)
		next.Set("settling", true)
		scope = scope.Copy()
		scope.Set("established", true)
		if prepared := objectValue(request.Get("prepared")); prepared != nil {
			next.Set("prepared", prepared)
			scope.Set("retained", append(values(scope.Get("retained")), prepared))
		}
		next.Set("scope", scope)
		return h.retainAutomationTool(ctx, user, next, nil)
	}
	if prepared := objectValue(next.Get("prepared")); prepared != nil && next.Get("published") != true {
		_, err := h.automationNative(scope.Copy().Merge(j.New("op", "filesCommitPrepared", "prepared", prepared)))
		if err != nil {
			return h.retainAutomationTool(ctx, user, next, err)
		}
		next.Set("published", true)
	}
	if (op == "add" || op == "change" || op == "archive") && next.Get("notified") != true {
		if h.effect != nil {
			if _, err := h.callback(context.WithoutCancel(ctx), "agendaChanged", user, j.New("automationOnly", true)); err != nil {
				return h.retainAutomationTool(ctx, user, next, err)
			}
		}
		next.Set("notified", true)
	}
	reply := h.automationApplicationResult(j.New("op", op, "toolResult", true), next.Get("savedValue"))
	if reply.Get("error") != nil {
		return h.retainAutomationTool(ctx, user, next, fmt.Errorf("%s", stringValue(reply.Get("error"))))
	}
	if next.Get("toolInvocation") == nil {
		if err := h.forgetPublicWrite(context.WithoutCancel(ctx), user, stringValue(next.Get("callId"))); err != nil {
			return h.retainAutomationTool(ctx, user, next, err)
		}
	}
	return reply
}
