package conversations

import (
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	j "github.com/aristath/go-storage/jsonvalue"
)

var messageResultPattern = regexp.MustCompile(`^message:([1-9]\d*):result:([^\r\n\x{2028}\x{2029}]+)$`)
var escapedResultComponent = regexp.MustCompile(`(?:%[0-9A-Fa-f]{2})+`)
var jobResultPattern = regexp.MustCompile(`^job:([^:]+):(result|arguments|record)$`)
var loopResultPattern = regexp.MustCompile(`^loop:([^:]+):(\d+):result$`)

// MessageToolResultID shares the existing message reference format with context preparation.
func MessageToolResultID(messageID any, partID string) string {
	if !safeInt(messageID) || num(messageID) <= 0 {
		return ""
	}
	return "message:" + j.String(messageID) + ":result:" + encodeURIComponent(partID)
}

func parseMessageResult(id string) (*Object, error) {
	if !strings.HasPrefix(id, "message:") {
		return nil, nil
	}
	match := messageResultPattern.FindStringSubmatch(id)
	if match == nil {
		return nil, fmt.Errorf("Invalid chat result reference")
	}
	message := j.Number(match[1])
	part, err := url.PathUnescape(match[2])
	if !safeInt(message) || err != nil {
		return nil, fmt.Errorf("Invalid chat result reference")
	}
	// decodeURIComponent checks escaped UTF-8 while preserving raw UTF-16,
	// including an unescaped lone surrogate in an existing reference.
	for _, escaped := range escapedResultComponent.FindAllString(match[2], -1) {
		decoded, _ := url.PathUnescape(escaped)
		if !utf8.ValidString(decoded) {
			return nil, fmt.Errorf("Invalid chat result reference")
		}
	}
	return New("messageId", message, "partId", part), nil
}

func (a *autonomyRequest) resultRecord(id string) (*Object, error) {
	records, err := a.toolRecords("results")
	if err != nil {
		return nil, err
	}
	for _, value := range records.Values() {
		if obj(value).Get("id") == id {
			return obj(value), nil
		}
	}
	return nil, nil
}

func (a *autonomyRequest) resultWrite(record *Object, remove bool) error {
	session := str(record.Get("sessionId"))
	if session == "" {
		return fmt.Errorf("A saved result requires an owning conversation")
	}
	directory, id := str(a.q.Get("directory")), str(record.Get("id"))
	row, err := a.stateRead(directory, session)
	if err != nil {
		return err
	}
	if row == nil {
		return stateStorage(fmt.Errorf("A saved result requires an owning conversation"))
	}
	chat := obj(clone(row.Get("chat")))
	state, err := toolRecordMap(chat, "results")
	if err != nil {
		return err
	}
	chat.Ensure("state").Set("results", state)
	if old := state.Get(id); old != nil && !j.DeepEqual(old, record) {
		return stateStorage(fmt.Errorf("Saved result changed; retry against its current owner"))
	}
	if truth(a.q.Get("recovering")) && (remove && state.Get(id) == nil || !remove && j.DeepEqual(state.Get(id), record)) {
		return a.stateConfirm(directory, row)
	}
	if remove {
		state.Del(id)
	} else {
		state.Set(id, record)
	}
	return a.toolResultSave(directory, row, chat)
}

func (a *autonomyRequest) resultMaterialize(jobs *jobStore) (any, error) {
	q, input := a.q, obj(a.q.Get("input"))
	content := str(input.Get("result"))
	size := len(j.UTF8(content))
	estimate := math.Ceil(float64(size) / 3)
	if q.Has("estimatedTokens") {
		estimate = num(q.Get("estimatedTokens"))
	}
	maximum := 10000.0
	if q.Has("maxInlineTokens") {
		maximum = num(q.Get("maxInlineTokens"))
	}
	budget := 12000.0
	if input.Has("maxContextBytes") {
		budget = num(input.Get("maxContextBytes"))
	}
	inline := estimate <= maximum && float64(size) <= budget
	if q.Get("command") == "materialize-inline" {
		return inline, nil
	}
	if inline {
		return New("kind", "inline"), nil
	}
	cleaned := false
	if truth(q.Get("cleanupDue")) {
		a.q = q.Copy().Merge(New("command", "retention-plan"))
		targets, err := a.resultRetention(jobs)
		if err == nil {
			a.q = q.Copy().Merge(New("command", "retention-apply", "targets", targets))
			_, err = a.resultRetention(jobs)
			cleaned = err == nil
		}
		a.q = q
	}
	sha := autonomyHash(content)
	id := str(q.Get("id"))
	if !q.Has("id") {
		id = autonomyHash(string(Encode([]any{input.Get("sessionId"), input.Get("toolCallId"), sha})))
	}
	var record *Object
	var err error
	if q.Has("id") {
		record, err = a.resultRecord(id)
	} else {
		var records *Object
		records, err = a.toolSessionRecords(str(input.Get("sessionId")), "results")
		if err == nil {
			record, err = toolRecord(records, id, str(input.Get("sessionId")), "results")
		}
	}
	if err != nil {
		return nil, err
	}
	if record != nil {
		if record.Get("sha256") != sha || record.Get("sessionId") != input.Get("sessionId") || record.Get("toolCallId") != input.Get("toolCallId") || record.Get("content") != content {
			return nil, fmt.Errorf("Tool result ID is already used")
		}
		if truth(q.Get("recovering")) {
			row, err := a.stateRead(str(q.Get("directory")), str(record.Get("sessionId")))
			if err != nil {
				return nil, err
			}
			if row == nil {
				return nil, stateStorage(fmt.Errorf("Published result is unavailable; restore it before retrying"))
			}
			if err := a.stateConfirm(str(q.Get("directory")), row); err != nil {
				return nil, err
			}
		}
		return New("kind", "stored", "record", record.Without("content"), "existing", true, "cleaned", cleaned), nil
	}
	path := ""
	if truth(input.Get("sessionId")) {
		path = str(input.Get("sessionId")) + ".md#result-" + id
	}
	record = New("id", id, "path", path, "expiresAt", num(q.Get("now"))+30*24*60*60*1000, "sha256", sha, "sizeBytes", size, "estimatedTokens", estimate, "sessionId", input.Get("sessionId"), "messageId", input.Get("messageId"), "toolCallId", input.Get("toolCallId"), "content", content)
	if err := a.resultWrite(record, false); err != nil {
		return nil, err
	}
	records, err := a.toolSessionRecords(str(input.Get("sessionId")), "results")
	var saved *Object
	if err == nil {
		saved, err = toolRecord(records, id, str(input.Get("sessionId")), "results")
	}
	if err != nil {
		return nil, err
	}
	if saved == nil || autonomyHash(str(saved.Get("content"))) != sha {
		return nil, stateStorage(fmt.Errorf("Tool result verification failed"))
	}
	return New("kind", "stored", "record", record.Without("content"), "existing", false, "cleaned", cleaned), nil
}

func (a *autonomyRequest) resultRead(jobs *jobStore) (any, error) {
	q, id, session := a.q, str(a.q.Get("id")), str(a.q.Get("sessionId"))
	var content string
	missing := func() (any, error) { return nil, fmt.Errorf("Tool result '%s' is not available in this session", id) }
	if strings.HasPrefix(id, "message:") {
		reference, err := parseMessageResult(id)
		if err != nil {
			return nil, err
		}
		row, err := a.stateRead(str(q.Get("directory")), session)
		if err != nil {
			return nil, err
		}
		message := messageByID(obj(row.Get("chat")), reference.Get("messageId"))
		found := false
		for _, value := range arr(obj(message.Get("content")).Get("parts")) {
			part := obj(value)
			if part.Get("type") == "tool_result" && part.Get("id") == reference.Get("partId") {
				content, found = str(part.Get("result")), true
			}
		}
		if !found {
			return missing()
		}
	} else if strings.HasPrefix(id, "checkpoint:") {
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		page, err := a.checkpointPage(jobs, id)
		if err != nil {
			return nil, err
		}
		return New("ok", true, "text", string(Encode(page)), "data", New("resultId", id, "nextOffset", page.Get("next_offset"), "offset", q.Get("offset"), "offsetUnit", "jobs")), nil
	} else if match, loop := jobResultPattern.FindStringSubmatch(id), loopResultPattern.FindStringSubmatch(id); match != nil || loop != nil {
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		jobID := ""
		if match != nil {
			jobID = match[1]
		} else {
			jobID = loop[1]
		}
		job, err := jobs.metadata(jobID)
		if err != nil {
			return nil, err
		}
		if job == nil || obj(job.Get("owner")).Get("sessionId") != session || obj(job.Get("owner")).Get("userId") != q.Get("userId") {
			return missing()
		}
		var value any
		if loop != nil {
			value, err = jobs.workflowResult(jobID, j.Number(loop[2]))
		} else {
			switch match[2] {
			case "arguments":
				value, err = jobs.arguments(jobID)
			case "result":
				value, err = jobs.result(jobID)
			default:
				arguments, failure := jobs.arguments(jobID)
				if failure != nil {
					return nil, failure
				}
				result, failure := jobs.result(jobID)
				if failure != nil {
					return nil, failure
				}
				value = New("job_id", jobID, "call_id", job.Get("callId"), "name", job.Get("name"), "status", job.Get("status"), "owner", job.Get("owner"), "arguments", arguments, "result", result, "external", job.Get("external"), "created_at", job.Get("createdAt"), "updated_at", job.Get("updatedAt"))
			}
		}
		if err != nil {
			return nil, err
		}
		if value == nil {
			return nil, fmt.Errorf("This job has no saved output yet; inspect its status or wait")
		}
		content = string(Encode(value))
	} else {
		records, err := a.toolSessionRecords(session, "results")
		if err != nil {
			return nil, err
		}
		record, err := toolRecord(records, id, session, "results")
		if err != nil {
			return nil, err
		}
		if record == nil || record.Get("sessionId") != session {
			return missing()
		}
		content = str(record.Get("content"))
	}
	page := toolResultPage(content, num(q.Get("offset")), num(q.Get("maximum")), num(q.Get("budget")))
	return New("ok", true, "text", page.Get("text"), "data", New("resultId", id).Merge(obj(page.Get("data")))), nil
}

func (a *autonomyRequest) resultPinned(jobs *jobStore, session string) (bool, error) {
	row, err := a.stateRead(str(a.q.Get("directory")), session)
	if err != nil {
		return false, err
	}
	if row == nil {
		return true, stateStorage(fmt.Errorf("Result conversation is unavailable; retention is deferred"))
	}
	if obj(obj(row.Get("chat")).Get("metadata")).Get("archived_at") == nil {
		return true, nil
	}
	queueDirectory := str(a.q.Get("queueDirectory"))
	if queueDirectory == "" {
		queueDirectory = str(a.q.Get("directory"))
	}
	queued, err := a.stateRead(queueDirectory, session)
	if err != nil {
		return false, err
	}
	rows, err := queueRows(obj(queued.Get("chat")))
	if err != nil {
		return false, stateStorage(err)
	}
	for _, row := range rows {
		if slices.Contains([]string{"queued", "running"}, str(row.Get("status"))) {
			return true, nil
		}
	}
	if jobs != nil {
		rows, err := jobs.sessionJobs(session)
		if err != nil {
			return false, err
		}
		for _, value := range rows {
			row := obj(value)
			if jobPending(row) {
				return true, nil
			}
			if parent := str(obj(row.Get("owner")).Get("parentJobId")); parent != "" {
				row, err := jobs.metadata(parent)
				if err != nil {
					return false, err
				}
				if jobPending(row) {
					return true, nil
				}
			}
		}
	}
	return false, nil
}

func (a *autonomyRequest) resultRetention(jobs *jobStore) (any, error) {
	q := a.q
	if q.Get("command") == "retention-plan" {
		records, err := a.toolRecords("results")
		if err != nil {
			return nil, err
		}
		targets := []any{}
		for _, value := range records.Values() {
			record := obj(value)
			if num(record.Get("expiresAt")) > num(q.Get("now")) {
				continue
			}
			pinned, err := a.resultPinned(jobs, str(record.Get("sessionId")))
			if err != nil {
				return nil, err
			}
			if pinned {
				continue
			}
			targets = append(targets, New("id", record.Get("id"), "sessionId", record.Get("sessionId"), "source", autonomyHash(string(Encode(record)))))
		}
		return targets, nil
	}
	for _, value := range arr(q.Get("targets")) {
		target := obj(value)
		session, id := str(target.Get("sessionId")), str(target.Get("id"))
		row, err := a.stateRead(str(q.Get("directory")), session)
		if err != nil {
			return nil, err
		}
		if row == nil {
			return nil, stateStorage(fmt.Errorf("Result conversation is unavailable; retention is deferred"))
		}
		record := obj(obj(obj(row.Get("chat")).Get("state")).Get("results")).Get(id)
		if record == nil {
			if err := a.stateConfirm(str(q.Get("directory")), row); err != nil {
				return nil, err
			}
			continue
		}
		if autonomyHash(string(Encode(record))) != target.Get("source") {
			return nil, stateStorage(fmt.Errorf("Saved result changed; retention is deferred"))
		}
		pinned, err := a.resultPinned(jobs, session)
		if err != nil {
			return nil, err
		}
		if pinned {
			return nil, stateStorage(fmt.Errorf("Saved result is in use; retention is deferred"))
		}
		if err := a.resultWrite(obj(record), true); err != nil {
			return nil, err
		}
	}
	return len(arr(q.Get("targets"))), nil
}

func (a *autonomyRequest) savedToolResults(jobs *jobStore) (any, error) {
	q := a.q
	switch str(q.Get("command")) {
	case "materialize", "materialize-inline":
		return a.resultMaterialize(jobs)
	case "result-remove":
		records, err := a.toolSessionRecords(str(q.Get("sessionId")), "results")
		if err != nil {
			return nil, err
		}
		record, err := toolRecord(records, str(q.Get("id")), str(q.Get("sessionId")), "results")
		if err != nil {
			return nil, err
		}
		if record == nil {
			row, err := a.stateRead(str(q.Get("directory")), str(q.Get("sessionId")))
			if err != nil {
				return nil, err
			}
			return nil, a.stateConfirm(str(q.Get("directory")), row)
		}
		if record.Get("sha256") != q.Get("sha256") {
			return nil, stateStorage(fmt.Errorf("Saved result changed; removal is deferred"))
		}
		return nil, a.resultWrite(record, true)
	case "read":
		return a.resultRead(jobs)
	case "retention-plan", "retention-apply":
		return a.resultRetention(jobs)
	case "estimate":
		return math.Ceil(float64(len(j.UTF8(str(q.Get("content"))))) / 3), nil
	case "message-reference":
		id := MessageToolResultID(q.Get("messageId"), str(q.Get("partId")))
		if id == "" {
			return nil, nil
		}
		if !utf8.ValidString(str(q.Get("partId"))) {
			return nil, fmt.Errorf("URI malformed")
		}
		return id, nil
	case "parse-reference":
		return parseMessageResult(str(q.Get("id")))
	}
	return nil, fmt.Errorf("Unknown tool result operation")
}
