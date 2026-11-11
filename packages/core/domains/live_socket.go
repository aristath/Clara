package domains

import (
	"bufio"
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

const liveWindowBytes = 256 * 1024
const liveChunkChars = 16 * 1024
const liveTimeout = 35 * time.Second

type liveSocketSubscription struct {
	id, channel, runID      string
	playbookID, sourceRunID string
	after                   int
	stop                    context.CancelFunc
	activity                *activitySubscription
	source                  <-chan *j.Object
	ready                   bool
	data                    string
	level                   *j.Object
}
type liveSocketReceipt struct {
	bytes int
	at    time.Time
}
type liveSocket struct {
	handler            *Handler
	conn               *websocket.Conn
	ctx                context.Context
	user               string
	notify             chan struct{}
	subs               map[string]*liveSocketSubscription
	order              []*liveSocketSubscription
	outstanding        map[int64]liveSocketReceipt
	bytes, nextChannel int
	sequence           int64
	failed             bool
}

func wakeLive(channel chan struct{}) {
	select {
	case channel <- struct{}{}:
	default:
	}
}

func (h *Handler) liveSocketHTTP(w http.ResponseWriter, r *http.Request, user string) {
	if user == "" {
		jsonResponse(w, 401, j.New("message", "Login required"))
		return
	}
	if !websocket.IsWebSocketUpgrade(r) {
		jsonResponse(w, 404, j.New("message", "Not found"))
		return
	}
	if err := h.restoreObservations(r.Context()); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	if err := h.rememberObservations(r.Context()); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	// Application authentication has already checked the origin and profile.
	upgrade := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, Subprotocols: websocket.Subprotocols(r)}
	conn, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	s := &liveSocket{handler: h, conn: conn, ctx: ctx, user: user, notify: make(chan struct{}, 1), subs: map[string]*liveSocketSubscription{}, outstanding: map[int64]liveSocketReceipt{}, sequence: 1}
	defer func() {
		for id := range s.subs {
			s.remove(id)
		}
	}()
	conn.SetReadLimit(64 * 1024)
	var pong atomic.Int64
	pong.Store(time.Now().UnixNano())
	conn.SetPongHandler(func(string) error { pong.Store(time.Now().UnixNano()); return nil })
	requests := make(chan *j.Object, 64)
	go func() {
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil {
				cancel()
				return
			}
			var q *j.Object
			if kind == websocket.TextMessage {
				value, err := j.Decode(data)
				if err == nil {
					q = objectValue(value)
				}
			}
			select {
			case requests <- q:
			case <-ctx.Done():
				return
			}
		}
	}()
	s.send(j.New("type", "hello", "instance", h.activity.state().Get("instance")), false)
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for !s.failed {
		select {
		case <-ctx.Done():
			return
		case <-h.done.Done():
			return
		case q := <-requests:
			if !s.request(q) {
				_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "Invalid live request"), time.Now().Add(liveTimeout))
				return
			}
		case <-s.notify:
		case now := <-ticker.C:
			if now.Sub(time.Unix(0, pong.Load())) > liveTimeout {
				return
			}
			for _, receipt := range s.outstanding {
				if now.Sub(receipt.at) > liveTimeout {
					return
				}
			}
			if conn.WriteControl(websocket.PingMessage, nil, now.Add(liveTimeout)) != nil {
				return
			}
			s.send(j.New("type", "heartbeat"), false)
		}
		s.sources()
		s.pump()
	}
}

func (s *liveSocket) send(frame *j.Object, tracked bool) {
	if s.failed {
		return
	}
	if tracked {
		frame.Set("seq", s.sequence)
		s.sequence++
	}
	data := j.Encode(frame)
	_ = s.conn.SetWriteDeadline(time.Now().Add(liveTimeout))
	if err := s.conn.WriteMessage(websocket.TextMessage, data); err != nil {
		s.failed = true
		return
	}
	if tracked {
		s.outstanding[s.sequence-1] = liveSocketReceipt{len(data), time.Now()}
		s.bytes += len(data)
	}
}
func (s *liveSocket) remove(id string) {
	if sub := s.subs[id]; sub != nil {
		delete(s.subs, id)
		s.order = slices.DeleteFunc(s.order, func(item *liveSocketSubscription) bool { return item == sub })
		if sub.stop != nil {
			sub.stop()
		}
		if sub.activity != nil {
			sub.activity.close()
		}
	}
}
func (s *liveSocket) problem(id string, status int, message string) {
	s.remove(id)
	s.send(j.New("type", "error", "id", id, "status", status, "error", message), false)
}
func liveInteger(value any) (int64, bool) {
	n, ok := j.Number(value).(float64)
	if !ok {
		return 0, false
	}
	return int64(n), !math.IsNaN(n) && !math.IsInf(n, 0) && math.Trunc(n) == n && math.Abs(n) <= 9007199254740991
}
func (s *liveSocket) request(q *j.Object) bool {
	if q == nil {
		return false
	}
	switch q.Get("type") {
	case "ack":
		seq, ok := liveInteger(q.Get("seq"))
		if !ok {
			return false
		}
		if receipt, ok := s.outstanding[seq]; ok {
			s.bytes -= receipt.bytes
			delete(s.outstanding, seq)
		}
		return true
	case "ping":
		s.send(j.New("type", "heartbeat"), false)
		return true
	}
	id := stringValue(q.Get("id"))
	if id == "" || liveUTF16Length(id) > 128 {
		return false
	}
	if q.Get("type") == "unsubscribe" {
		s.remove(id)
		return true
	}
	if q.Get("type") != "subscribe" {
		return false
	}
	channel := stringValue(q.Get("channel"))
	if !slices.Contains([]string{"activity", "chat", "playbook", "input", "output"}, channel) {
		return false
	}
	after := int64(0)
	if channel == "chat" {
		after = -1
	}
	if q.Has("after") {
		value, ok := liveInteger(q.Get("after"))
		if !ok || value < -1 {
			return false
		}
		after = value
	}
	for _, field := range []string{"instance", "sessionId", "playbookId", "runId"} {
		if q.Get(field) != nil {
			if _, ok := q.Get(field).(string); !ok {
				return false
			}
		}
	}
	if s.subs[id] == nil && len(s.subs) >= 64 {
		s.problem(id, 429, "Too many live subscriptions")
		return true
	}
	s.remove(id)
	sub := &liveSocketSubscription{id: id, channel: channel, after: int(after), playbookID: stringValue(q.Get("playbookId")), sourceRunID: stringValue(q.Get("runId")), ready: channel == "activity" || channel == "chat" || channel == "input" || channel == "output"}
	s.subs[id] = sub
	s.order = append(s.order, sub)
	ctx, cancel := context.WithCancel(s.ctx)
	sub.stop = cancel
	switch channel {
	case "activity":
		activity, state, reason := s.handler.activity.subscribeSocket(s.user, stringValue(q.Get("instance")), after)
		sub.activity = activity
		if reason != "" {
			sub.after = int(contextNumber(state.Get("last")))
			s.send(j.New("type", "reset", "id", id, "instance", state.Get("instance"), "cursor", state.Get("last"), "reason", reason), false)
		}
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-sub.activity.wake:
					wakeLive(s.notify)
				}
			}
		}()
	case "chat":
		session := stringValue(q.Get("sessionId"))
		if session == "" {
			s.problem(id, 400, "A chat session is required")
			break
		}
		fields := j.New("directory", filepath.Join(s.handler.root, "users", s.user, "chats"), "userId", s.user, "sessionId", session)
		value, err := s.handler.conversationRead(fields, "store-session")
		if err != nil {
			s.problem(id, 503, err.Error())
			break
		}
		if value == nil {
			s.problem(id, 404, "Conversation not found")
			break
		}
		if err := s.handler.conversationUnlocked(fields, objectValue(value)); err != nil {
			var failure failure
			status := 503
			if errors.As(err, &failure) {
				status = failure.status
			}
			s.problem(id, status, err.Error())
			break
		}
		if err := s.handler.cleanupChatRuns(ctx); err != nil {
			s.problem(id, 503, err.Error())
			break
		}
		run, err := s.handler.selectLiveChat(s.user, session, stringValue(q.Get("runId")), q.Get("allowRecent") == true)
		if err != nil {
			s.problem(id, 503, err.Error())
			break
		}
		if run == nil || run.Get("sessionId") != session {
			s.send(j.New("type", "subscribed", "id", id, "metadata", nil), false)
			s.remove(id)
			break
		}
		sub.runID = stringValue(run.Get("id"))
		state, wake, leave, err := s.handler.liveRuns.Watch(s.user, sub.runID)
		if err != nil {
			s.problem(id, 503, err.Error())
			break
		}
		if state == nil {
			leave()
			s.send(j.New("type", "subscribed", "id", id, "metadata", nil), false)
			s.remove(id)
			break
		}
		if sub.after >= len(values(state.Get("streamEvents"))) && sub.after != -1 {
			leave()
			s.problem(id, 409, "Reply replay position is unavailable; reload saved history")
			break
		}
		s.send(j.New("type", "subscribed", "id", id, "metadata", j.New("runId", sub.runID, "assistantMessageId", state.Get("assistantMessageId"), "originalAssistantMessageId", state.Get("rootAssistantMessageId"))), false)
		go func() {
			defer leave()
			for {
				select {
				case <-ctx.Done():
					return
				case <-wake:
					wakeLive(s.notify)
				}
			}
		}()
	default:
		sub.source = s.handler.liveSourceFrames(ctx, s.user, q, s.notify)
	}
	return true
}

func (h *Handler) liveSourceFrames(ctx context.Context, user string, q *j.Object, notify chan struct{}) <-chan *j.Object {
	frames := make(chan *j.Object, 1)
	go func() {
		defer close(frames)
		send := func(frame *j.Object) bool {
			select {
			case frames <- frame:
				wakeLive(notify)
				return true
			case <-ctx.Done():
				return false
			}
		}
		if q.Get("channel") == "playbook" {
			h.streamPlaybook(ctx, user, q, send)
			return
		}
		if h.streamEffect == nil {
			send(j.New("type", "error", "status", 503, "error", "Live source is unavailable"))
			return
		}
		config, err := h.audioConfig()
		if err != nil {
			send(j.New("type", "error", "status", 503, "error", err.Error()))
			return
		}
		response, err := h.streamEffect(ctx, "liveSource", user, q.Copy().Merge(j.New("config", config)))
		if err != nil {
			send(j.New("type", "error", "status", 503, "error", err.Error()))
			return
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			send(j.New("type", "error", "status", 503, "error", "Live source is unavailable"))
			return
		}
		reader := bufio.NewReader(response.Body)
		for {
			line, err := reader.ReadBytes('\n')
			if len(strings.TrimSpace(string(line))) > 0 {
				value, failure := j.Decode(line)
				frame := objectValue(value)
				if failure != nil || frame == nil {
					send(j.New("type", "error", "status", 503, "error", "Live source returned unreadable data"))
					return
				}
				if !send(frame) {
					return
				}
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					send(j.New("type", "error", "status", 503, "error", "Live source was interrupted"))
				} else {
					send(j.New("type", "end"))
				}
				return
			}
		}
	}()
	return frames
}

func (s *liveSocket) sourceFrame(sub *liveSocketSubscription) bool {
	if sub.source == nil {
		return false
	}
	select {
	case frame, open := <-sub.source:
		if !open {
			s.remove(sub.id)
			return false
		}
		switch frame.Get("type") {
		case "ready":
			run := objectValue(frame.Get("record"))
			if run == nil || run.Get("id") != sub.sourceRunID || run.Get("playbookId") != sub.playbookID || !playbookVisible(run, s.user) {
				s.problem(sub.id, 404, "Playbook run not found")
				return false
			}
			if frame.Get("available") != true {
				s.send(j.New("type", "subscribed", "id", sub.id, "metadata", nil), false)
				s.remove(sub.id)
				return false
			}
			sub.ready = true
			s.send(j.New("type", "subscribed", "id", sub.id, "metadata", j.New("runId", run.Get("id"), "assistantMessageId", nil, "originalAssistantMessageId", nil)), false)
		case "line":
			sub.data = stringValue(frame.Get("data"))
		case "level":
			sub.level = j.New("peak", frame.Get("peak"), "available", frame.Get("available"))
		case "end":
			if sub.channel == "playbook" {
				s.send(j.New("type", "end", "id", sub.id), true)
			}
			s.remove(sub.id)
		case "error":
			status := int(contextNumber(frame.Get("status")))
			if status == 0 {
				status = 503
			}
			s.problem(sub.id, status, stringValue(frame.Get("error")))
		}
		return true
	default:
		return false
	}
}
func (s *liveSocket) sources() {
	for _, sub := range slices.Clone(s.order) {
		if !sub.ready || sub.channel == "input" || sub.channel == "output" {
			s.sourceFrame(sub)
		}
	}
}

func (s *liveSocket) pump() {
	advanced := true
	for advanced && s.bytes < liveWindowBytes && !s.failed {
		advanced = false
		channels := slices.Clone(s.order)
		for range len(channels) {
			if s.bytes >= liveWindowBytes || s.failed {
				break
			}
			sub := channels[s.nextChannel%len(channels)]
			s.nextChannel = (s.nextChannel + 1) % len(channels)
			if s.subs[sub.id] != sub || !sub.ready {
				continue
			}
			if sub.activity != nil {
				event, reset, cursor := sub.activity.socketNext(sub.after)
				sub.after = cursor
				if reset != nil {
					s.send(j.New("type", "reset", "id", sub.id, "instance", reset.Get("instance"), "cursor", reset.Get("last"), "reason", "expired"), false)
				} else if event != nil {
					s.send(j.New("type", "activity", "id", sub.id, "event", event), true)
					advanced = true
				}
				continue
			}
			if sub.data == "" && sub.runID != "" {
				event, done, err := s.handler.liveRuns.NextEvent(s.user, sub.runID, sub.after)
				if err != nil {
					s.problem(sub.id, 503, err.Error())
					continue
				}
				if event != nil {
					sub.after++
					sub.data = string(j.Encode(event.Merge(j.New("eventIndex", sub.after)))) + "\n\n"
				} else if done {
					s.send(j.New("type", "end", "id", sub.id), true)
					s.remove(sub.id)
					advanced = true
					continue
				}
			}
			if sub.data == "" && sub.channel == "playbook" {
				if s.sourceFrame(sub) {
					advanced = true
				}
				if s.subs[sub.id] != sub {
					continue
				}
			}
			if sub.data != "" {
				chunk, rest := liveChunk(sub.data)
				sub.data = rest
				s.send(j.New("type", "data", "id", sub.id, "data", chunk), true)
				advanced = true
			} else if sub.level != nil {
				s.send(sub.level.Copy().Merge(j.New("type", "level", "id", sub.id)), true)
				sub.level = nil
				advanced = true
			}
		}
	}
}
func liveUTF16Length(value string) int {
	n := 0
	for _, r := range value {
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}
func liveChunk(value string) (string, string) {
	units, end := 0, 0
	for index, r := range value {
		size := 1
		if r > 0xffff {
			size = 2
		}
		if units+size > liveChunkChars {
			break
		}
		units += size
		end = index + utf8.RuneLen(r)
	}
	return value[:end], value[end:]
}
