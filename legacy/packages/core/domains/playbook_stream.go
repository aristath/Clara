package domains

import (
	"context"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// This is the existing bounded playbook replay, now owned by Core. The retained
// native execution host keeps its opaque snapshot across Core replacement; it does not
// classify events, truncate output, or decide completion and expiry.
type playbookStream struct {
	state *j.Object
	timer *time.Timer
	wake  chan struct{}
}

func streamLine(event any) string { return "data: " + string(j.Encode(event)) + "\n\n" }

func playbookEventKey(event *j.Object) string {
	id, ok := event.Get("id").(string)
	if !ok {
		return ""
	}
	if path, ok := event.Get("loopPath").(string); ok && path != "" {
		return path + "/" + id
	}
	return id
}

func playbookStreamTerminal(event *j.Object) bool {
	switch event.Get("type") {
	case "done", "error", "cancelled":
		return true
	}
	return false
}

func (h *Handler) playbookStreamCall(q *j.Object) *j.Object {
	h.playbookStreamMu.Lock()
	defer h.playbookStreamMu.Unlock()
	host, id := stringValue(q.Get("host")), stringValue(q.Get("id"))
	if host == "" || id == "" {
		return j.New("error", "Playbook stream identity is required")
	}
	key := string(j.Encode([]any{host, id}))
	if h.playbookStreams == nil {
		h.playbookStreams = map[string]*playbookStream{}
	}
	current := h.playbookStreams[key]
	now := time.Now().UnixMilli()
	expired := func(state *j.Object) bool {
		deadline := contextNumber(state.Get("expiresAt"))
		return deadline > 0 && deadline <= float64(now)
	}
	if current != nil && expired(current.state) {
		if current.timer != nil {
			current.timer.Stop()
		}
		delete(h.playbookStreams, key)
		close(current.wake)
		current = nil
	}
	if current == nil {
		if state := objectValue(q.Get("stream")); state != nil && !expired(state) {
			current = &playbookStream{state: objectValue(j.Clone(state)), wake: make(chan struct{})}
			h.playbookStreams[key] = current
			h.expirePlaybookStream(key, host, id, current)
		}
	}
	callID := stringValue(q.Get("callId"))
	if q.Get("command") == "start" && (current == nil || current.state.Get("lastCall") != callID) || q.Get("command") == "ensure" && current == nil {
		if current != nil && current.timer != nil {
			current.timer.Stop()
		}
		if current != nil {
			close(current.wake)
		}
		current = &playbookStream{state: j.New("generation", callID, "status", "running", "events", []any{}, "tokenBuffers", []any{}, "dropped", 0, "aborted", false, "lastCall", callID), wake: make(chan struct{})}
		h.playbookStreams[key] = current
	}
	if current == nil {
		return j.New("result", nil)
	}
	s := current.state
	if previous := objectValue(q.Get("stream")); previous != nil && previous.Get("generation") != s.Get("generation") {
		return j.New("error", "Playbook stream belongs to a newer registration")
	}
	if callID != "" && s.Get("lastCall") != callID {
		switch q.Get("command") {
		case "emit":
			event := objectValue(q.Get("event"))
			line := streamLine(event)
			buffers := values(s.Get("tokenBuffers"))
			key := playbookEventKey(event)
			at := len(buffers)
			for index, entry := range buffers {
				if values(entry)[0] == key {
					at = index
					break
				}
			}
			if event.Get("type") == "node:token" {
				if text, ok := event.Get("text").(string); ok && key != "" {
					previous := ""
					if at < len(buffers) {
						previous = stringValue(values(buffers[at])[1])
					} else {
						buffers = append(buffers, nil)
					}
					units := j.CodeUnits(previous + text)
					buffers[at] = []any{key, j.FromUnits(units[max(0, len(units)-8192):])}
				}
			} else {
				events := append(values(s.Get("events")), line)
				if len(events) > 1000 {
					events = events[1:]
					s.Set("dropped", contextNumber(s.Get("dropped"))+1)
				}
				s.Set("events", events)
				if (event.Get("type") == "node:complete" || event.Get("type") == "node:error") && at < len(buffers) {
					buffers = append(buffers[:at], buffers[at+1:]...)
				}
			}
			s.Set("tokenBuffers", buffers)
			s.Merge(j.New("line", line, "terminal", playbookStreamTerminal(event), "lastCall", callID))
		case "abort":
			s.Merge(j.New("aborted", true, "lastCall", callID))
			h.cancelNativePlaybook(host, id, "", context.Canceled)
		case "finish":
			s.Merge(j.New("status", q.Get("status"), "line", ": finished\n\n", "terminal", true, "lastCall", callID))
			if !s.Has("expiresAt") {
				s.Set("expiresAt", now+5*60*1000)
				h.expirePlaybookStream(key, host, id, current)
			}
		}
		if s.Get("lastCall") == callID {
			close(current.wake)
			current.wake = make(chan struct{})
		}
	}
	result := j.New("stream", j.Clone(s))
	if q.Get("command") == "replay" {
		lines, done := []any{}, s.Get("status") != "running"
		if dropped := contextNumber(s.Get("dropped")); dropped > 0 {
			lines = append(lines, streamLine(j.New("type", "live-stream:truncated", "dropped", dropped)))
		}
		for _, line := range values(s.Get("events")) {
			lines = append(lines, line)
			if event, err := j.Decode([]byte(strings.TrimPrefix(stringValue(line), "data: "))); err == nil && playbookStreamTerminal(objectValue(event)) {
				done = true
			}
		}
		for _, entry := range values(s.Get("tokenBuffers")) {
			buffer := values(entry)
			if text := stringValue(buffer[1]); text != "" {
				lines = append(lines, streamLine(j.New("type", "node:token", "id", buffer[0], "text", text)))
			}
		}
		result.Merge(j.New("lines", lines, "done", done))
	}
	return j.New("result", result)
}

// The subscription cursor is opaque transport data, not a second replay owner.
func nextPlaybookStream(state, cursor *j.Object) *j.Object {
	dropped := contextNumber(state.Get("dropped"))
	if cursor == nil {
		cursor = j.New("after", dropped-1, "tokens", "")
		if dropped > 0 {
			return j.New("cursor", cursor, "frame", j.New("type", "line", "data", streamLine(j.New("type", "live-stream:truncated", "dropped", dropped))))
		}
	}
	cursor = cursor.Copy()
	after := contextNumber(cursor.Get("after"))
	if after < dropped-1 {
		return j.New("cursor", cursor, "done", true, "frame", j.New("type", "error", "status", 409, "error", "Playbook replay is unavailable; reload saved run state"))
	}
	if index, events := int(after+1-dropped), values(state.Get("events")); index >= 0 && index < len(events) {
		cursor.Set("after", after+1)
		return j.New("cursor", cursor, "frame", j.New("type", "line", "data", events[index]))
	}
	if nodes := objectValue(cursor.Get("nodeTokens")); nodes != nil {
		current := j.New()
		for _, value := range values(state.Get("tokenBuffers")) {
			buffer := values(value)
			if len(buffer) == 2 {
				current.Set(stringValue(buffer[0]), nodes.Get(stringValue(buffer[0])))
			}
		}
		cursor.Set("nodeTokens", current)
		for _, value := range values(state.Get("tokenBuffers")) {
			buffer := values(value)
			if len(buffer) != 2 {
				continue
			}
			id, text := stringValue(buffer[0]), stringValue(buffer[1])
			before := stringValue(current.Get(id))
			if text == before {
				continue
			}
			current.Set(id, text)
			event := j.New("type", "node:token", "id", id, "text", strings.TrimPrefix(text, before))
			if !strings.HasPrefix(text, before) {
				event.Set("replace", true)
			}
			return j.New("cursor", cursor, "frame", j.New("type", "line", "data", streamLine(event)))
		}
		return j.New("cursor", cursor, "done", state.Get("status") != "running")
	}
	buffers := []string{}
	for _, value := range values(state.Get("tokenBuffers")) {
		buffers = append(buffers, stringValue(values(value)[1]))
	}
	snapshot := strings.Join(buffers, "\n")
	if snapshot != "" && snapshot != cursor.Get("tokens") {
		cursor.Set("tokens", snapshot)
		return j.New("cursor", cursor, "frame", j.New("type", "line", "data", streamLine(j.New("type", "node:token", "id", "live", "text", snapshot, "replace", true))))
	}
	return j.New("cursor", cursor, "done", state.Get("status") != "running")
}

func (h *Handler) expirePlaybookStream(key, host, id string, stream *playbookStream) {
	deadline := contextNumber(stream.state.Get("expiresAt"))
	if deadline <= 0 {
		return
	}
	generation := stream.state.Get("generation")
	stream.timer = time.AfterFunc(time.Until(time.UnixMilli(int64(deadline))), func() {
		h.playbookStreamMu.Lock()
		if h.playbookStreams[key] != stream {
			h.playbookStreamMu.Unlock()
			return
		}
		delete(h.playbookStreams, key)
		close(stream.wake)
		h.playbookStreamMu.Unlock()
		h.expirePlaybookInvocation(host, id)
		if h.effect != nil && h.done.Err() == nil {
			_, _ = h.contextProvider(h.done, h.defaultUser, "playbook-stream-expired", j.New("host", host, "id", id, "generation", generation))
		}
	})
}

func (h *Handler) detachPlaybookStreams() {
	h.playbookStreamMu.Lock()
	defer h.playbookStreamMu.Unlock()
	for _, stream := range h.playbookStreams {
		if stream.timer != nil {
			stream.timer.Stop()
		}
		close(stream.wake)
	}
	h.playbookStreams = nil
}

func (h *Handler) watchPlaybookStream(host, id string) (*j.Object, <-chan struct{}) {
	h.playbookStreamMu.Lock()
	defer h.playbookStreamMu.Unlock()
	stream := h.playbookStreams[string(j.Encode([]any{host, id}))]
	if stream == nil {
		return nil, nil
	}
	return objectValue(j.Clone(stream.state)), stream.wake
}

// Public subscriptions read replay in Core; the retained native execution host
// supplies the canonical record and opaque replacement observation.
func (h *Handler) streamPlaybook(ctx context.Context, user string, q *j.Object, send func(*j.Object) bool) {
	value, err := h.contextProvider(ctx, user, "playbook-stream", j.New("id", q.Get("runId")))
	if err != nil {
		send(j.New("type", "error", "status", 503, "error", err.Error()))
		return
	}
	observation := objectValue(value)
	if observation.Get("record") == nil {
		send(j.New("type", "ready", "record", nil, "available", false))
		return
	}
	host, id := stringValue(observation.Get("host")), stringValue(q.Get("runId"))
	if host == "" {
		send(j.New("type", "error", "status", 503, "error", "Playbook stream provider is unavailable"))
		return
	}
	if reply := h.playbookStreamCall(j.New("host", host, "id", id, "command", "get", "stream", observation.Get("stream"))); reply.Has("error") {
		send(j.New("type", "error", "status", 503, "error", reply.Get("error")))
		return
	}
	state, wake := h.watchPlaybookStream(host, id)
	if !send(j.New("type", "ready", "record", observation.Get("record"), "playbookId", q.Get("playbookId"), "available", state != nil)) || state == nil {
		return
	}
	generation := state.Get("generation")
	var cursor *j.Object
	for {
		if state == nil || state.Get("generation") != generation {
			send(j.New("type", "error", "status", 409, "error", "Playbook replay is unavailable; reload saved run state"))
			return
		}
		next := nextPlaybookStream(state, cursor)
		cursor = objectValue(next.Get("cursor"))
		if frame := objectValue(next.Get("frame")); frame != nil {
			if !send(frame) {
				return
			}
		} else if next.Get("done") != true {
			select {
			case <-ctx.Done():
				return
			case <-wake:
			}
		}
		if next.Get("done") == true {
			send(j.New("type", "end"))
			return
		}
		state, wake = h.watchPlaybookStream(host, id)
	}
}
