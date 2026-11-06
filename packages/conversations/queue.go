package conversations

import (
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"sort"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Queue records stay in the canonical conversation. This index is derived from
// file fingerprints; accepted identities live in the existing worker guard.
type queueFile struct {
	fingerprint string
	rows        []*Object
	err         error
}

var queueFiles = map[string]queueFile{}

func queueContent(value any) *Object {
	if text, ok := value.(string); ok {
		parsed, err := Decode([]byte(text))
		if err == nil && strings.HasPrefix(j.Trim(text), "{") {
			value = parsed
		} else {
			parts := []any{}
			if text != "" {
				parts = append(parts, New("type", "text", "text", text))
			}
			return New("version", 1, "parts", parts)
		}
	}
	parts := normalizeParts(arr(obj(value).Get("parts")))
	version := 1
	for _, value := range parts {
		switch obj(value).Get("type") {
		case "external_context":
			version = 3
		case "tool_call", "tool_result":
			if version < 2 {
				version = 2
			}
		}
	}
	return New("version", version, "parts", parts)
}
func queueRow(chat *Object, key string, value any) (*Object, error) {
	row := obj(value).Copy()
	if row.Get("id") == nil {
		row.Set("id", jsNumber(key))
	}
	if row.Get("session_id") == nil {
		row.Set("session_id", obj(chat.Get("metadata")).Get("id"))
	}
	id := j.Number(row.Get("id"))
	session := obj(chat.Get("metadata")).Get("id")
	if row == nil || !safeInt(id) || num(id) < 1 || string(Encode(id)) != key || row.Get("session_id") != session || !isString(row.Get("request_id")) || !followUpFinite(j.Number(row.Get("created_at"))) {
		return nil, errors.New("Conversation queue receipt is unreadable; accepted work has been preserved")
	}
	switch row.Get("status") {
	case "queued", "running", "done", "failed":
	default:
		return nil, errors.New("Conversation queue status is unreadable; recovery will retry")
	}
	row.Set("id", id)
	row.Set("created_at", j.Number(row.Get("created_at")))
	if row.Get("message_id") != nil {
		id := j.Number(row.Get("message_id"))
		if !safeInt(id) || num(id) < 1 {
			return nil, errors.New("Conversation queue message is unreadable; recovery will retry")
		}
		row.Set("message_id", id)
	}
	if row.Get("run_id") != nil && !isString(row.Get("run_id")) {
		return nil, errors.New("Conversation queue run is unreadable; recovery will retry")
	}
	options := row.Get("options")
	if options == nil {
		options = "{}"
	}
	if obj(options) != nil {
		options = string(Encode(options))
	}
	row.Set("options", options)
	content := row.Get("content")
	if content == nil && row.Get("status") != "done" && row.Get("message_id") != nil {
		message := messageByID(chat, row.Get("message_id"))
		if message == nil || message.Get("role") != "user" {
			return nil, errors.New("Accepted queue content is unavailable; restore its transcript before retrying")
		}
		content = string(Encode(message.Get("content")))
	}
	if content == nil {
		if row.Get("status") != "done" {
			return nil, errors.New("Accepted queue content is unavailable; recovery will retry")
		}
		content = `{"version":3,"parts":[]}`
	}
	if obj(content) != nil {
		content = string(Encode(content))
	}
	if !isString(content) {
		return nil, errors.New("Accepted queue content is unreadable; recovery will retry")
	}
	row.Set("content", content)
	return row, nil
}
func queueRows(chat *Object) ([]*Object, error) {
	queue := obj(chat.Get("state")).Get("queue")
	if queue != nil && obj(queue) == nil {
		return nil, errors.New("Conversation queue is unreadable; accepted work has been preserved")
	}
	rows := []*Object{}
	for _, key := range obj(queue).Keys() {
		row, err := queueRow(chat, key, obj(queue).Get(key))
		if err != nil {
			return nil, err
		}
		rows = append(rows, row)
	}
	return rows, nil
}
func queueKey(root, session string, id any) string {
	return root + "\x00" + session + "\x00" + string(Encode(id))
}
func queueRemember(known *Object, root string, row *Object) {
	key := queueKey(root, str(row.Get("session_id")), row.Get("id"))
	if row.Get("status") == "queued" || row.Get("status") == "running" || row.Get("status") == "failed" {
		known.Set(key, true)
	} else {
		known.Del(key)
	}
}
func (a *autonomyRequest) queueInventory(root string) ([]*Object, []any, error) {
	files, err := scanFiles(root)
	if err != nil {
		return nil, nil, err
	}
	rows := []*Object{}
	diagnostics := []any{}
	present := map[string]bool{}
	known := a.guard.Ensure("queues")
	for _, value := range files {
		file := obj(value)
		session := str(file.Get("id"))
		key := root + "\x00" + session
		present[key] = true
		if file.Has("error") {
			diagnostics = append(diagnostics, New("id", session, "error", file.Get("error")))
			continue
		}
		fingerprint, err := Fingerprint(str(file.Get("path")))
		saved, found := queueFiles[key]
		if err == nil && (!found || saved.fingerprint != fingerprint || saved.err != nil) {
			document, failure := Read(root, session)
			if failure == nil && document == nil {
				failure = errors.New("Conversation queue is unavailable; recovery will retry")
			}
			var values []*Object
			if failure == nil {
				values, failure = queueRows(obj(document.Get("chat")))
			}
			saved = queueFile{fingerprint, values, failure}
			queueFiles[key] = saved
		}
		if err == nil {
			err = saved.err
		}
		if err != nil {
			diagnostics = append(diagnostics, New("id", session, "error", err.Error()))
			continue
		}
		retained := map[string]bool{}
		for _, row := range saved.rows {
			retained[queueKey(root, session, row.Get("id"))] = true
		}
		missing := false
		for _, key := range known.Keys() {
			if strings.HasPrefix(key, root+"\x00"+session+"\x00") && !retained[key] {
				missing = true
			}
		}
		if missing {
			diagnostics = append(diagnostics, New("id", session, "error", "Accepted queue receipt is unavailable; restore it before retrying"))
			continue
		}
		for _, row := range saved.rows {
			queueRemember(known, root, row)
			rows = append(rows, row.Copy())
		}
	}
	for _, key := range known.Keys() {
		if strings.HasPrefix(key, root+"\x00") {
			session := strings.Split(key[len(root)+1:], "\x00")[0]
			if !present[root+"\x00"+session] {
				diagnostics = append(diagnostics, New("id", session, "error", "Accepted conversation queue is unavailable; restore it before retrying"))
			}
		}
	}
	for key := range queueFiles {
		if strings.HasPrefix(key, root+"\x00") && !present[key] {
			delete(queueFiles, key)
		}
	}
	sort.SliceStable(rows, func(i, j int) bool { return num(rows[i].Get("id")) < num(rows[j].Get("id")) })
	ids, requests := map[string]string{}, map[string]string{}
	bad := map[string]bool{}
	for _, row := range rows {
		session, id, request := str(row.Get("session_id")), string(Encode(row.Get("id"))), str(row.Get("request_id"))
		for _, pair := range []struct {
			index map[string]string
			key   string
		}{{ids, id}, {requests, request}} {
			if owner, exists := pair.index[pair.key]; exists {
				bad[owner] = true
				bad[session] = true
			} else {
				pair.index[pair.key] = session
			}
		}
	}
	good := []*Object{}
	for _, row := range rows {
		if !bad[str(row.Get("session_id"))] {
			good = append(good, row)
		}
	}
	for session := range bad {
		diagnostics = append(diagnostics, New("id", session, "error", "Conflicting queue receipt identity; restore the accepted records before retrying"))
	}
	return good, diagnostics, nil
}
func queueFind(rows []*Object, q *Object) *Object {
	for _, row := range rows {
		if (q.Get("id") != nil && row.Get("id") == q.Get("id")) || (q.Get("requestId") != nil && row.Get("request_id") == q.Get("requestId")) {
			return row.Copy()
		}
	}
	return nil
}
func queueWithRow(chat, row *Object) *Object {
	next := chat.Copy()
	state := obj(chat.Get("state")).Copy()
	if state == nil {
		state = New()
	}
	queue := obj(state.Get("queue")).Copy()
	if queue == nil {
		queue = New()
	}
	saved := row.Copy()
	if saved.Get("content_hash") == nil {
		saved.Set("content_hash", autonomyHash(str(saved.Get("content"))))
	}
	saved.Set("content", string(Encode(queueContent(saved.Get("content")))))
	if saved.Get("status") == "done" {
		saved.Del("options")
	}
	if saved.Get("status") == "done" || (saved.Get("message_id") != nil && messageByID(chat, saved.Get("message_id")) != nil) {
		saved.Del("content")
	}
	queue.Set(string(Encode(saved.Get("id"))), saved)
	state.Set("queue", queue)
	next.Set("state", state)
	return next
}
func queueWrite(root string, document, row *Object) error {
	_, err := Write(root, queueWithRow(obj(document.Get("chat")), row), false, "", str(document.Get("fingerprint")))
	return err
}
func queueConflict(row, q *Object) bool {
	return (q.Get("sessionId") != nil && row.Get("session_id") != q.Get("sessionId")) || !queueMatches(row, str(q.Get("content")))
}
func queueMatches(row *Object, content string) bool {
	if truth(row.Get("content_hash")) {
		return row.Get("content_hash") == autonomyHash(content)
	}
	return row.Get("content") == content
}
func (a *autonomyRequest) queue() (any, error) {
	root, err := filepath.Abs(str(a.q.Get("directory")))
	if err != nil {
		return nil, err
	}
	for _, dir := range []string{root, filepath.Join(root, "archived"), filepath.Join(root, "workers")} {
		if err = a.directory(dir); err != nil {
			return nil, err
		}
	}
	q := a.q
	command := str(q.Get("command"))
	known := a.guard.Ensure("queues")
	if command == "session" || command == "visible" || command == "steers" || command == "cutoff" || command == "clear" {
		return a.queueSession(root)
	}
	rows, diagnostics, err := a.queueInventory(root)
	if err != nil {
		return nil, err
	}
	if command == "candidates" {
		sessions := []any{}
		seen := map[string]bool{}
		for _, row := range rows {
			session := str(row.Get("session_id"))
			if row.Get("status") != "done" && !seen[session] {
				seen[session] = true
				sessions = append(sessions, session)
			}
		}
		return New("ids", sessions, "errors", diagnostics), nil
	}
	row := queueFind(rows, q)
	if row == nil && len(diagnostics) > 0 {
		return nil, fmt.Errorf("Queue receipt lookup is unavailable: %s", str(obj(diagnostics[0]).Get("error")))
	}
	if command == "list" {
		if len(diagnostics) > 0 {
			return nil, errors.New(str(obj(diagnostics[0]).Get("error")))
		}
		out := []any{}
		for _, row := range rows {
			out = append(out, row)
		}
		return out, nil
	}
	if command == "read" {
		return row, nil
	}
	if command == "accept" || command == "steer" {
		retired := obj(obj(a.guard.Get("deletedQueues")).Get(root + "\x00" + str(q.Get("requestId"))))
		if row == nil && retired != nil && a.deletedConversation(root, str(retired.Get("session_id"))) != "" {
			if queueConflict(retired, q) {
				return nil, errors.New("requestId was already used for a different message")
			}
			if command == "steer" {
				return New("receipt", nil), nil
			}
			return retired.Copy(), nil
		}
		if row != nil {
			if queueConflict(row, q) {
				return nil, errors.New("requestId was already used for a different message")
			}
			if row.Get("status") != "done" && row.Get("message_id") != nil {
				document, err := Read(root, str(row.Get("session_id")))
				if err != nil {
					return nil, err
				}
				if err = queueLinkedInput(obj(document.Get("chat")), row); err != nil {
					return nil, err
				}
			}
			if err = ConfirmPublication(root, str(row.Get("session_id"))); err != nil {
				return nil, err
			}
			if command == "accept" {
				return row, nil
			}
			if row.Get("message_id") != nil {
				return queueSteerResult(root, row, q)
			}
		}
		if command == "steer" && q.Get("runId") == nil {
			return New("receipt", nil), nil
		}
		if row == nil {
			session := str(q.Get("sessionId"))
			if err := deletionAdmission(a.guard, root, session); err != nil {
				return nil, err
			}
			document, err := Read(root, session)
			if session != "" && (err != nil || document == nil) {
				if err != nil {
					return nil, err
				}
				return nil, errors.New("Conversation is unavailable")
			}
			create := session == ""
			if create {
				session, err = jobUUID()
				if err != nil {
					return nil, err
				}
				document = New("chat", New("metadata", New("format", 2, "id", session, "name", emptyChatTitle, "name_source", "pending", "created_at", q.Get("now"), "updated_at", q.Get("now"), "agent_id", nil, "archived_at", nil, "meta", New()), "messages", []any{}))
			}
			id, err := runStore(New("op", "next-id", "directory", root))
			if err != nil {
				return nil, err
			}
			row = New("request_id", q.Get("requestId"), "session_id", session, "content", q.Get("content"), "options", q.Get("options"), "status", "queued", "message_id", nil, "run_id", nil, "error", nil, "created_at", q.Get("now"), "id", id)
			a.changed, a.retry = true, true
			_, err = Write(root, queueWithRow(obj(document.Get("chat")), row), create, "", str(document.Get("fingerprint")))
			if err != nil {
				return nil, err
			}
			queueRemember(known, root, row)
		}
		if command == "accept" {
			return row, nil
		}
		document, err := Read(root, str(row.Get("session_id")))
		if err != nil {
			return nil, err
		}
		chat, message, err := queueAppend(root, obj(document.Get("chat")), row, queueContent(row.Get("content")), q.Get("now"))
		if err != nil {
			return nil, err
		}
		row.Set("status", "done")
		row.Set("message_id", message.Get("id"))
		row.Set("run_id", q.Get("runId"))
		a.changed, a.retry = true, true
		_, err = Write(root, queueWithRow(chat, row), false, "", str(document.Get("fingerprint")))
		if err != nil {
			return nil, err
		}
		queueRemember(known, root, row)
		return queueSteerResult(root, row, q)
	}
	if command == "finish" {
		if row == nil || row.Get("run_id") != q.Get("runId") {
			return false, nil
		}
		if row.Get("status") != "running" {
			return false, ConfirmPublication(root, str(row.Get("session_id")))
		}
		status := q.Get("status")
		if status == "done" || status == "cancelled" {
			row.Set("status", "done")
			row.Set("error", nil)
		} else {
			row.Set("status", "failed")
			row.Set("error", fallback(q.Get("error"), status))
		}
		document, err := Read(root, str(row.Get("session_id")))
		if err != nil {
			return nil, err
		}
		a.changed, a.retry = true, true
		err = queueWrite(root, document, row)
		if err == nil {
			queueRemember(known, root, row)
		}
		return true, err
	}
	if command == "update" {
		if row == nil {
			return false, nil
		}
		if q.Get("expectedStatus") != nil && row.Get("status") != q.Get("expectedStatus") {
			return false, nil
		}
		changes := obj(q.Get("changes"))
		if changes.Has("id") && changes.Get("id") != row.Get("id") {
			return nil, errors.New("Cannot change queue identity")
		}
		if changes.Has("session_id") && changes.Get("session_id") != row.Get("session_id") {
			return nil, errors.New("Cannot change queue ownership")
		}
		document, err := Read(root, str(row.Get("session_id")))
		if err != nil {
			return nil, err
		}
		row = row.Merge(changes)
		a.changed, a.retry = true, true
		err = queueWrite(root, document, row)
		if err == nil {
			queueRemember(known, root, row)
		}
		return true, err
	}
	return nil, errors.New("Unknown conversation queue operation")
}
func queueAppend(root string, chat, row, content *Object, now any) (*Object, *Object, error) {
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if message.Get("request_id") == row.Get("request_id") {
			if message.Get("role") != "user" || string(Encode(queueContent(message.Get("content")))) != string(Encode(queueContent(content))) {
				return nil, nil, errors.New("Request receipt was reused for different message content")
			}
			return chat, message, nil
		}
	}
	id, err := runStore(New("op", "next-id", "directory", root))
	if err != nil {
		return nil, nil, err
	}
	message := New("id", id, "session_id", row.Get("session_id"), "role", "user", "content", queueContent(content), "created_at", now, "state", "final", "finalized_at", now, "request_id", row.Get("request_id"))
	chat = obj(clone(chat))
	chat.Set("messages", append(arr(chat.Get("messages")), message))
	obj(chat.Get("metadata")).Set("updated_at", now)
	return chat, message, nil
}

func (a *autonomyRequest) queueSession(root string) (any, error) {
	q := a.q
	session := str(q.Get("sessionId"))
	document, err := Read(root, session)
	if err != nil {
		return nil, err
	}
	if document == nil {
		if a.deletedConversation(root, session) != "" {
			if q.Get("command") == "cutoff" {
				return float64(0), nil
			}
			return []any{}, nil
		}
		return nil, errors.New("Conversation queue is unavailable; recovery will retry")
	}
	chat := obj(document.Get("chat"))
	rows, err := queueRows(chat)
	if err != nil {
		return nil, err
	}
	known := a.guard.Ensure("queues")
	present := map[string]bool{}
	for _, row := range rows {
		key := queueKey(root, session, row.Get("id"))
		present[key] = true
		queueRemember(known, root, row)
	}
	for _, key := range known.Keys() {
		if strings.HasPrefix(key, root+"\x00"+session+"\x00") && !present[key] {
			return nil, errors.New("Accepted queue receipt is unavailable; restore it before retrying")
		}
	}
	command := str(q.Get("command"))
	if (command == "visible" || command == "steers") && math.IsNaN(queueCutoff(chat)) {
		return nil, errors.New("Conversation history cutoff is unreadable; recovery will retry")
	}
	out := []any{}
	var cutoff float64
	next := chat
	for _, row := range rows {
		if num(row.Get("id")) > cutoff {
			cutoff = num(row.Get("id"))
		}
		switch command {
		case "visible":
			if row.Get("status") != "done" && num(row.Get("id")) > queueCutoff(chat) {
				out = append(out, row)
			}
		case "session":
			out = append(out, row)
		case "steers":
			if row.Get("run_id") == q.Get("runId") && row.Get("status") == "done" && row.Get("message_id") != nil && row.Get("error") == nil && num(row.Get("id")) > queueCutoff(chat) {
				out = append(out, row.Get("message_id"))
			}
		case "clear":
			if row.Get("status") != "done" {
				row.Set("status", "done")
				row.Set("error", "Conversation history was edited")
				next = queueWithRow(next, row)
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if command == "steers" {
			return num(out[i]) < num(out[j])
		}
		return num(obj(out[i]).Get("id")) < num(obj(out[j]).Get("id"))
	})
	if command == "cutoff" {
		return cutoff, nil
	}
	if next != chat {
		a.changed, a.retry = true, true
		_, err = Write(root, next, false, "", str(document.Get("fingerprint")))
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			queueRemember(known, root, row)
		}
	}
	return out, nil
}

func queueSteerResult(root string, row, q *Object) (any, error) {
	result := New("receipt", row)
	if row.Get("status") != "done" || row.Get("error") != nil || q.Get("runId") == nil || row.Get("run_id") != q.Get("runId") {
		return result, nil
	}
	document, err := Read(root, str(row.Get("session_id")))
	if err != nil {
		return nil, err
	}
	if document == nil {
		return nil, errors.New("Accepted steering conversation is unavailable; recovery will retry")
	}
	chat := obj(document.Get("chat"))
	if math.IsNaN(queueCutoff(chat)) {
		return nil, errors.New("Conversation history cutoff is unreadable; recovery will retry")
	}
	if num(row.Get("id")) <= queueCutoff(chat) {
		return result, nil
	}
	message := messageByID(chat, row.Get("message_id"))
	if message == nil || message.Get("role") != "user" {
		return nil, errors.New("Accepted steering message is unavailable; recovery will retry")
	}
	if err = queueLinkedInput(chat, row); err != nil {
		return nil, err
	}
	result.Set("message", New("id", message.Get("id"), "createdAt", message.Get("created_at")))
	return result, nil
}

func queuePayload(row *Object) (*Object, error) {
	value, err := Decode([]byte(str(row.Get("content"))))
	content := obj(value)
	if err != nil || content == nil {
		return nil, errors.New("Accepted queue content is unreadable; recovery will retry")
	}
	parts, ok := content.Get("parts").([]any)
	if !ok {
		return nil, errors.New("Accepted queue content is unreadable; recovery will retry")
	}
	for _, part := range parts {
		if !validPart(obj(part)) {
			return nil, errors.New("Accepted queue content is unreadable; recovery will retry")
		}
	}
	return content, nil
}
func queueLinkedInput(chat, row *Object) error {
	message := messageByID(chat, row.Get("message_id"))
	if message == nil || message.Get("role") != "user" || (message.Get("request_id") != nil && message.Get("request_id") != row.Get("request_id")) {
		return errors.New("Accepted queue message is unavailable; recovery will retry")
	}
	if hash := row.Get("content_hash"); isString(hash) {
		content := queueContent(message.Get("content"))
		if autonomyHash(string(Encode(content))) == hash {
			return nil
		}
		// Supported content versions can encode the same accepted parts.
		for _, version := range []float64{1, 2, 3} {
			content.Set("version", version)
			if autonomyHash(string(Encode(content))) == hash {
				return nil
			}
		}
		return errors.New("Queued message no longer matches its accepted content; restore it or discard the saved input")
	}
	return nil
}
