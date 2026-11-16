package conversations

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

const completionNotice = "_continue_chat_after_tool_result"

var jobIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,200}$`)
var jobPayloadPattern = regexp.MustCompile(`^(args|result|call-results|image-submission|video-submission)\.json$|^iterations/\d+/(meta|result)\.json$`)

type JobStorageError struct{ error }

func (e *JobStorageError) Unwrap() error { return e.error }
func jobStorage(message string) error    { return &JobStorageError{errors.New(message)} }

// JobStorageUnavailable keeps adapter failures on the native recovery path.
func JobStorageUnavailable(message string) error { return jobStorage(message) }
func jobPending(row *Object) bool {
	return slices.Contains([]string{"queued", "running", "pending"}, str(row.Get("status")))
}
func jobTerminal(row *Object) bool {
	return slices.Contains([]string{"succeeded", "failed", "cancelled", "unknown"}, str(row.Get("status")))
}

// Canonical action identity and physical conversation ownership also bind read-only views.
func jobOwnership(row *Object, id, session string) bool {
	return row.Get("id") == id && (session == "" || obj(row.Get("owner")).Get("sessionId") == session)
}
func jobInteger(v any) bool { return safeInt(v) && num(v) >= 0 }
func jobStrings(v any, ids bool) bool {
	a, ok := v.([]any)
	if !ok {
		return false
	}
	for _, v := range a {
		if !isString(v) || (ids && !jobIDPattern.MatchString(str(v))) {
			return false
		}
	}
	return true
}
func parseJob(v any) (*Object, error) {
	r := obj(v)
	o, s, event := obj(r.Get("owner")), obj(r.Get("summary")), obj(r.Get("event"))
	valid := r != nil && jobIDPattern.MatchString(str(r.Get("id"))) &&
		jobInteger(r.Get("revision")) && jobInteger(r.Get("order")) && num(r.Get("order")) >= 1 &&
		isString(r.Get("callKey")) && isString(r.Get("callId")) && isString(r.Get("name")) && o != nil &&
		isString(o.Get("userId")) && isString(o.Get("runId")) && isString(o.Get("workspace")) &&
		jobStrings(r.Get("resources"), false) && jobStrings(r.Get("dependencies"), true) &&
		(jobPending(r) || jobTerminal(r)) && jobInteger(r.Get("createdAt")) && jobInteger(r.Get("updatedAt")) &&
		(r.Has("deliveredAt") && (r.Get("deliveredAt") == nil || jobInteger(r.Get("deliveredAt")))) &&
		(r.Has("resultRevision") && (r.Get("resultRevision") == nil || jobInteger(r.Get("resultRevision")))) &&
		s != nil && isString(s.Get("argumentsPreview")) && jobStrings(s.Get("assetIds"), false)
	_, external := r.Get("external").([]any)
	_, artifacts := s.Get("artifacts").([]any)
	valid = valid && external && artifacts
	for _, v := range arr(r.Get("external")) {
		item := obj(v)
		valid = valid && item != nil && isString(item.Get("kind")) && isString(item.Get("id"))
	}
	for _, field := range []string{"outcomePreview", "filename", "path"} {
		valid = valid && s.Has(field) && (s.Get(field) == nil || isString(s.Get(field)))
	}
	_, okValue := s.Get("ok").(bool)
	valid = valid && s.Has("ok") && (s.Get("ok") == nil || okValue)
	_, cancellation := r.Get("cancelRequested").(bool)
	valid = valid && (!r.Has("cancelRequested") || cancellation) &&
		(!r.Has("callOutcomeIds") || jobStrings(r.Get("callOutcomeIds"), true))
	if event != nil {
		valid = valid && jobInteger(event.Get("id")) && event.Get("jobId") == r.Get("id") &&
			isString(event.Get("sessionId")) && slices.Contains([]string{"failure", "resume"}, str(event.Get("kind"))) &&
			slices.Contains([]string{"queued", "running", "done"}, str(event.Get("status"))) && jobInteger(event.Get("attempts")) &&
			jobInteger(event.Get("createdAt")) && jobInteger(event.Get("nextAttemptAt")) &&
			event.Has("runId") && (event.Get("runId") == nil || isString(event.Get("runId")))
	} else {
		valid = valid && r.Has("event") && r.Get("event") == nil
	}
	if !valid {
		return nil, fmt.Errorf("Invalid tool job record")
	}
	return obj(clone(r)), nil
}
func parseJobPayload(v any) (*Object, error) {
	if text, ok := v.(string); ok {
		decoded, err := Decode([]byte(text))
		if err == nil {
			v = decoded
		}
	}
	p := obj(v)
	if revision, ok := p.Get("revision").(string); ok && strings.TrimSpace(revision) != "" {
		if n := jsNumber(revision); jobInteger(n) {
			p.Set("revision", n)
		}
	}
	if p == nil || !jobInteger(p.Get("revision")) || !p.Has("value") {
		return nil, fmt.Errorf("Invalid tool job payload")
	}
	return p, nil
}
func jobMetadata(row *Object) *Object {
	return obj(clone(row.Without("revision", "order", "callKey", "resultRevision", "summary", "event", "callOutcomeIds", "archived", "input_ref", "result_ref")))
}
