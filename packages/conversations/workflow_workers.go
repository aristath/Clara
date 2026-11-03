package conversations

import (
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (s *jobStore) workflowAdmitAgent(job, body, row, context *Object) error {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	session := "system_worker_" + str(job.Get("id"))
	if job.Get("name") != "repeat" {
		session += "_" + string(Encode(row.Get("index")))
	}
	document, err := Read(s.files.chats, session)
	if err != nil {
		return &jobStorageError{err}
	}
	if document == nil {
		root, _ := filepath.Abs(s.files.chats)
		for _, key := range obj(s.queueGuard.Get("queues")).Keys() {
			if strings.HasPrefix(key, root+"\x00"+session+"\x00") {
				return jobStorage("Accepted worker conversation is unavailable; restore it before retrying")
			}
		}
	}
	owner := obj(job.Get("owner"))
	var chat *Object
	if document != nil {
		chat = obj(clone(document.Get("chat")))
		meta := obj(obj(chat.Get("metadata")).Get("meta"))
		system := obj(meta.Get("system"))
		if system.Get("kind") != "worker" || system.Get("jobId") != job.Get("id") || system.Get("ownerUserId") != owner.Get("userId") {
			return fmt.Errorf("Worker session ownership mismatch")
		}
		system.Set("iteration", row.Get("index"))
		if body.Has("reasoning_effort") {
			meta.Set("reasoning_effort", body.Get("reasoning_effort"))
		}
		obj(chat.Get("metadata")).Set("updated_at", s.files.now)
	} else {
		system := New("kind", "worker", "jobId", job.Get("id"), "iteration", row.Get("index"), "ownerUserId", owner.Get("userId"))
		for _, field := range []string{"parentSessionId", "agent", "systemPrompt", "profile", "workspace"} {
			var value any
			switch field {
			case "parentSessionId":
				value = owner.Get("sessionId")
			case "agent":
				value = body.Get("agent")
			case "systemPrompt":
				value = body.Get("system_prompt")
			default:
				value = owner.Get(field)
			}
			if value != nil {
				system.Set(field, value)
			}
		}
		meta := New("system", system)
		if body.Has("reasoning_effort") {
			meta.Set("reasoning_effort", body.Get("reasoning_effort"))
		}
		meta.Set("listening_mode", "disabled")
		chat = New("metadata", New("format", 2, "id", session, "name", "Worker: "+str(job.Get("name")), "name_source", "manual", "created_at", s.files.now, "updated_at", s.files.now, "agent_id", body.Get("agent"), "archived_at", nil, "meta", meta), "messages", []any{})
	}
	if _, err = Write(s.files.chats, chat, document == nil, "", str(document.Get("fingerprint"))); err != nil {
		return &jobStorageError{err}
	}
	prompt := str(body.Get("prompt"))
	if job.Get("name") != "spawn_clara_agent" {
		value, err := workflowCalculate("render", New("prompt", prompt, "context", context))
		if err != nil {
			return err
		}
		prompt = str(value) + "\n\nIteration input (JSON data):\n" + string(Encode(context))
	}
	options := New()
	if body.Has("agent") {
		options.Set("agentId", body.Get("agent"))
	}
	a := &autonomyRequest{q: New("directory", s.files.chats, "command", "accept", "requestId", "workflow:"+str(job.Get("id"))+":"+string(Encode(row.Get("index"))), "sessionId", session, "content", string(Encode(New("version", 1, "parts", []any{New("type", "text", "text", prompt)}))), "options", string(Encode(options)), "now", s.files.now), guard: s.queueGuard}
	accepted, err := a.queue()
	if err != nil {
		return &jobStorageError{err}
	}
	return s.workflowLink(str(job.Get("id")), row.Get("index"), New("sessionId", session, "queueId", obj(accepted).Get("id")))
}

func (s *jobStore) workflowQueue(row *Object) (*Object, *Object, error) {
	if row.Get("queueId") == nil || !isString(row.Get("sessionId")) {
		return nil, nil, jobStorage("Worker checkpoint is unavailable; recovery will retry")
	}
	document, err := Read(s.files.chats, str(row.Get("sessionId")))
	if err != nil {
		return nil, nil, &jobStorageError{err}
	}
	if document == nil {
		return nil, nil, jobStorage("Worker conversation is unavailable; recovery will retry")
	}
	rows, err := queueRows(obj(document.Get("chat")))
	if err != nil {
		return nil, nil, &jobStorageError{err}
	}
	queue := queueFind(rows, New("id", row.Get("queueId")))
	if queue == nil {
		return nil, nil, jobStorage("Worker queue entry is unavailable; recovery will retry")
	}
	return document, queue, nil
}
func (s *jobStore) workflowAcknowledge(row *Object) error {
	if row.Get("queueId") == nil {
		return nil
	}
	document, queue, err := s.workflowQueue(row)
	if err != nil || queue.Get("status") != "failed" {
		return err
	}
	queue.Set("status", "done")
	return queueWrite(s.files.chats, document, queue)
}

func (s *jobStore) workflowCancel(id string) (any, error) {
	rows, err := s.workflowRows(id, 0, -1, true)
	if err != nil {
		return nil, err
	}
	sessions := []any{}
	for _, value := range rows {
		row := obj(value)
		if row.Get("sessionId") == nil {
			continue
		}
		if !slices.Contains(sessions, row.Get("sessionId")) {
			sessions = append(sessions, row.Get("sessionId"))
		}
		if row.Get("queueId") != nil {
			document, queue, failure := s.workflowQueue(row)
			if failure != nil {
				return nil, failure
			}
			if queue.Get("status") == "queued" {
				queue.Set("status", "failed")
				queue.Set("error", "cancelled")
				if err = queueWrite(s.files.chats, document, queue); err != nil {
					return nil, err
				}
			}
		}
	}
	value, err := s.run("children", []any{id})
	if err != nil {
		return nil, err
	}
	children := []any{}
	for _, value := range arr(value) {
		child := obj(value)
		if !jobTerminal(child) {
			children = append(children, child.Get("id"))
		}
	}
	return New("sessions", sessions, "children", children), nil
}

var workflowThinking = regexp.MustCompile(`(?s)<think>.*?</think>`)
var workflowUnclosedThinking = regexp.MustCompile(`(?s)<think>.*$`)
var workflowJSONFence = workflowRegexp("(?s)^\\s*```(?:json)?\\s*\n(.*?)\n```\\s*$")

func workflowClean(text string) string {
	return j.Trim(workflowUnclosedThinking.ReplaceAllString(workflowThinking.ReplaceAllString(text, ""), ""))
}
func (s *jobStore) workflowAgentResult(job, row *Object, running []any) (string, *Object, error) {
	document, queue, err := s.workflowQueue(row)
	if err != nil {
		return "", nil, err
	}
	system := obj(obj(obj(obj(document.Get("chat")).Get("metadata")).Get("meta")).Get("system"))
	if system.Get("jobId") != job.Get("id") || system.Get("ownerUserId") != obj(job.Get("owner")).Get("userId") {
		return "", nil, jobStorage("Worker ownership does not match its workflow; restore its saved linkage")
	}
	if queue.Get("status") == "queued" || queue.Get("status") == "running" || slices.Contains(running, row.Get("sessionId")) {
		return "", nil, nil
	}
	value, err := s.run("children", []any{job.Get("id"), row.Get("sessionId"), row.Get("index")})
	if err != nil {
		return "", nil, err
	}
	children, ids := arr(value), []any{}
	for _, value := range children {
		child := obj(value)
		if !jobTerminal(child) {
			return "", nil, nil
		}
		ids = append(ids, child.Get("id"))
	}
	if !truth(job.Get("cancelRequested")) {
		value, err = s.run("hasUnfinishedEvents", []any{row.Get("sessionId")})
		if err != nil || truth(value) {
			return "", nil, err
		}
	}
	chat := obj(document.Get("chat"))
	run := obj(obj(obj(chat.Get("state")).Get("runs")).Get(str(queue.Get("run_id"))))
	if queue.Get("error") == "cancelled" || queue.Get("error") == "Conversation history was edited" || run.Get("status") == "cancelled" {
		return "cancelled", New("ok", false, "text", "Agent cancelled.", "data", New("cancelled", true, "session_id", row.Get("sessionId"))), nil
	}
	if queue.Get("status") == "failed" {
		return "failed", New("ok", false, "text", fallback(queue.Get("error"), "Agent failed."), "data", New("session_id", row.Get("sessionId"))), nil
	}
	if run == nil || run.Get("id") != queue.Get("run_id") || run.Get("refId") != row.Get("sessionId") || run.Get("status") != "done" || messageByID(chat, queue.Get("message_id")) == nil {
		return "", nil, jobStorage("Worker completion record is unavailable; restore its saved run and input before retrying")
	}
	var last *Object
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if message.Get("role") == "assistant" && num(message.Get("id")) > num(queue.Get("message_id")) {
			last = message
		}
	}
	texts := []string{}
	for _, part := range arr(queueContent(last.Get("content")).Get("parts")) {
		if obj(part).Get("type") == "text" {
			texts = append(texts, str(obj(part).Get("text")))
		}
	}
	text, final := workflowClean(strings.Join(texts, "")), ""
	if len(texts) > 0 {
		final = workflowClean(texts[len(texts)-1])
	}
	data := New("session_id", row.Get("sessionId"), "child_job_ids", ids)
	if match := workflowJSONFence.FindStringSubmatch(final); match != nil {
		final = match[1]
	}
	if decoded, failure := Decode([]byte(final)); failure == nil {
		data.Set("json", decoded)
	}
	result := New("ok", true, "text", text, "data", data)
	result.Merge(workflowOutputs(workflowResults(children)))
	return "succeeded", result, nil
}
