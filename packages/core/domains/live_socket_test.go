package domains

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

func liveSocketFixture(t *testing.T, setup ...func(*Handler)) (*Handler, *websocket.Conn) {
	t.Helper()
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	t.Cleanup(h.Close)
	for _, configure := range setup {
		configure(h)
	}
	fields := j.New("directory", filepath.Join(root, "users", "user-1", "chats"), "sessionId", "chat", "userId", "user-1", "command", "create", "name", "Example", "now", float64(time.Now().UnixMilli()))
	if _, err := h.conversationState("mutation", fields); err != nil {
		t.Fatal(err)
	}
	liveSocketCall(t, h, "create", "sessionId", "chat", "directory", fields.Get("directory"))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", false) }))
	t.Cleanup(server.Close)
	dial := websocket.Dialer{Subprotocols: []string{"clara-live-v1"}}
	conn, _, err := dial.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/api/live/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	if frame := socketRead(t, conn); frame.Get("type") != "hello" || frame.Get("instance") == "" {
		t.Fatal("missing live handshake", frame)
	}
	return h, conn
}

func liveSocketCall(t *testing.T, h *Handler, command string, fields ...any) *j.Object {
	t.Helper()
	reply := h.liveRuns.Call(context.Background(), j.New("command", command, "userId", "user-1", "id", "run").Merge(j.New(fields...)))
	if reply.Has("error") {
		t.Fatal(command, reply.Get("error"))
	}
	return reply
}

func socketWrite(t *testing.T, conn *websocket.Conn, fields ...any) {
	t.Helper()
	if err := conn.WriteMessage(websocket.TextMessage, j.Encode(j.New(fields...))); err != nil {
		t.Fatal(err)
	}
}

func socketRead(t *testing.T, conn *websocket.Conn) *j.Object {
	t.Helper()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, data, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return objectValue(value)
}

func TestNativeLiveSocketExpiresChatReplayOnSubscription(t *testing.T) {
	h, conn := liveSocketFixture(t)
	liveSocketCall(t, h, "text", "text", "Saved answer")
	liveSocketCall(t, h, "finish", "status", "done", "now", float64(time.Now().Add(-11*time.Minute).UnixMilli()))
	socketWrite(t, conn, "type", "subscribe", "id", "chat", "channel", "chat", "sessionId", "chat", "runId", "run", "allowRecent", true)
	if frame := socketRead(t, conn); frame.Get("type") != "subscribed" || frame.Get("metadata") != nil {
		t.Fatal("expired replay was served", frame)
	}
	if state, err := h.liveRuns.Snapshot("user-1", "run"); err != nil || state != nil {
		t.Fatal("expired replay remained registered", state, err)
	}
}

func TestNativeLiveSocketChunksReplayUnderAcknowledgedWindowWithoutCancellingModel(t *testing.T) {
	h, conn := liveSocketFixture(t)
	text := strings.Repeat("x", 2*1024*1024) + "🌿"
	liveSocketCall(t, h, "text", "text", text)
	socketWrite(t, conn, "type", "subscribe", "id", "chat", "channel", "chat", "sessionId", "chat")
	if frame := socketRead(t, conn); frame.Get("type") != "subscribed" || objectValue(frame.Get("metadata")).Get("runId") != "run" {
		t.Fatal("missing exact-run metadata", frame)
	}
	frames := []*j.Object{}
	var replay strings.Builder
	bytes := 0
	for bytes < liveWindowBytes {
		frame := socketRead(t, conn)
		if frame.Get("type") != "data" {
			t.Fatal("unexpected replay frame", frame)
		}
		if liveUTF16Length(stringValue(frame.Get("data"))) > 16*1024 {
			t.Fatal("oversized replay chunk")
		}
		bytes += len(j.Encode(frame))
		frames = append(frames, frame)
		replay.WriteString(stringValue(frame.Get("data")))
	}
	if bytes > liveWindowBytes+100000 {
		t.Fatal("acknowledged window did not bound replay", bytes)
	}
	for _, frame := range frames {
		socketWrite(t, conn, "type", "ack", "seq", frame.Get("seq"))
	}
	for !strings.HasSuffix(replay.String(), "\n\n") {
		frame := socketRead(t, conn)
		if frame.Get("type") != "data" {
			t.Fatal("replay did not resume after acknowledgement", frame)
		}
		replay.WriteString(stringValue(frame.Get("data")))
		socketWrite(t, conn, "type", "ack", "seq", frame.Get("seq"))
	}
	value, err := j.Decode([]byte(strings.TrimSpace(replay.String())))
	if err != nil || objectValue(value).Get("text") != text || contextNumber(objectValue(value).Get("eventIndex")) != 0 {
		t.Fatal("chunking changed the original event", err)
	}
	socketWrite(t, conn, "type", "unsubscribe", "id", "chat")
	socketWrite(t, conn, "type", "ping")
	if socketRead(t, conn).Get("type") != "heartbeat" {
		t.Fatal("subscription blocked control frames")
	}
	conn.Close()
	state, err := h.liveRuns.Snapshot("user-1", "run")
	if err != nil || state.Get("status") != "running" || state.Get("aborted") == true {
		t.Fatal("observer disconnect stopped generation", err)
	}
}

func TestNativeLiveSocketActivityRestartExpiryAndProfileIsolation(t *testing.T) {
	h, conn := liveSocketFixture(t)
	instance := h.activity.state().Get("instance")
	socketWrite(t, conn, "type", "subscribe", "id", "activity", "channel", "activity", "after", 1, "instance", "old")
	if frame := socketRead(t, conn); frame.Get("type") != "reset" || frame.Get("reason") != "restart" {
		t.Fatal("restart cursor not reset", frame)
	}
	h.activity.emit(j.New("type", "private", "userId", "other"), true)
	h.activity.emit(j.New("type", "transient", "userId", "user-1"), false)
	h.activity.emit(j.New("type", "visible", "userId", "user-1"), true)
	if frame := socketRead(t, conn); frame.Get("type") != "activity" || objectValue(frame.Get("event")).Get("type") != "visible" {
		t.Fatal("profile visibility changed", frame)
	}
	socketWrite(t, conn, "type", "unsubscribe", "id", "activity")
	socketWrite(t, conn, "type", "ping")
	if socketRead(t, conn).Get("type") != "heartbeat" {
		t.Fatal("unsubscribe was not processed")
	}
	for range 5100 {
		h.activity.emit(j.New("type", "filler"), true)
	}
	socketWrite(t, conn, "type", "subscribe", "id", "expired", "channel", "activity", "after", 1, "instance", instance)
	if frame := socketRead(t, conn); frame.Get("type") != "reset" || frame.Get("reason") != "expired" {
		t.Fatal("expired replay was silently truncated", frame)
	}
}

func TestNativeLiveSocketPlaybookAndMetersUseFiniteSourcesAndPreserveVisibility(t *testing.T) {
	h, conn := liveSocketFixture(t, func(h *Handler) {
		if err := os.Mkdir(filepath.Join(h.appRoot, "data"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(h.appRoot, "data/runtime.json"), []byte(`{}`), 0600); err != nil {
			t.Fatal(err)
		}
		h.effect = func(_ context.Context, action, user string, args any) (any, error) {
			q := objectValue(args)
			if action == "domainObservations" {
				return j.New(), nil
			}
			if action != "contextProvider" || q.Get("provider") != "playbook-stream" || user != "user-1" {
				t.Errorf("unexpected playbook data source %s %s %s", action, user, j.Encode(q))
			}
			owner := "user-1"
			if q.Get("id") == "private" {
				owner = "other"
			}
			return j.New("host", "physical", "record", j.New("id", q.Get("id"), "playbookId", "recipe", "runAsUserId", owner, "triggeringUserId", owner)), nil
		}
		for _, id := range []string{"recipe-run", "private"} {
			base := j.New("host", "physical", "id", id)
			h.playbookStreamCall(base.Copy().Merge(j.New("command", "start", "callId", "start")))
			for index, event := range []any{j.New("type", "node:start", "id", "a"), j.New("type", "node:token", "id", "a", "text", "First"), j.New("type", "node:token", "id", "a", "text", " second")} {
				h.playbookStreamCall(base.Copy().Merge(j.New("command", "emit", "callId", fmt.Sprint(index), "event", event)))
			}
			h.playbookStreamCall(base.Copy().Merge(j.New("command", "finish", "callId", "finish", "status", "done")))
		}
		h.streamEffect = func(_ context.Context, action, user string, args any) (*http.Response, error) {
			q := objectValue(args)
			if action != "liveSource" || user != "user-1" || q.Get("channel") == "playbook" {
				t.Errorf("wrong physical meter scope %s %s %s", action, user, j.Encode(q))
			}
			wire := string(j.Encode(j.New("type", "level", "peak", 0.75, "available", true))) + "\n"
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(wire))}, nil
		}
	})
	socketWrite(t, conn, "type", "subscribe", "id", "playbook", "channel", "playbook", "playbookId", "recipe", "runId", "recipe-run")
	frames := []*j.Object{}
	for {
		frame := socketRead(t, conn)
		frames = append(frames, frame)
		if frame.Has("seq") {
			socketWrite(t, conn, "type", "ack", "seq", frame.Get("seq"))
		}
		if frame.Get("type") == "end" {
			break
		}
	}
	if len(frames) != 4 || frames[0].Get("type") != "subscribed" || !strings.Contains(stringValue(frames[2].Get("data")), "First second") {
		t.Fatal("playbook replay or token snapshots changed", frames)
	}
	state := objectValue(objectValue(h.playbookStreamCall(j.New("host", "physical", "id", "recipe-run", "command", "get")).Get("result")).Get("stream"))
	if state.Get("aborted") == true {
		t.Fatal("public subscription cancelled native execution")
	}
	for _, channel := range []string{"input", "output"} {
		socketWrite(t, conn, "type", "subscribe", "id", channel, "channel", channel)
		frame := socketRead(t, conn)
		if frame.Get("type") != "level" || frame.Get("id") != channel || frame.Get("available") != true || contextNumber(frame.Get("peak")) != 0.75 {
			t.Fatal("meter channel changed", frame)
		}
		socketWrite(t, conn, "type", "ack", "seq", frame.Get("seq"))
	}
	socketWrite(t, conn, "type", "subscribe", "id", "private", "channel", "playbook", "playbookId", "recipe", "runId", "private")
	if frame := socketRead(t, conn); frame.Get("type") != "error" || contextNumber(frame.Get("status")) != 404 {
		t.Fatal("private playbook output leaked", frame)
	}
}

func TestNativeLiveSocketRejectsMissingReplayAndMalformedProtocol(t *testing.T) {
	h, conn := liveSocketFixture(t)
	socketWrite(t, conn, "type", "subscribe", "id", "chat", "channel", "chat", "sessionId", "chat", "after", 20)
	if frame := socketRead(t, conn); frame.Get("type") != "error" || contextNumber(frame.Get("status")) != 409 {
		t.Fatal("invalid cursor silently completed", frame)
	}
	state, err := h.liveRuns.Snapshot("user-1", "run")
	if err != nil || state.Get("aborted") == true {
		t.Fatal("bad observation cancelled the model", err)
	}
	socketWrite(t, conn, "type", "subscribe", "id", "invalid", "channel", "unknown")
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, err = conn.ReadMessage()
	if !websocket.IsCloseError(err, 1008) {
		t.Fatal("malformed protocol was not rejected", err)
	}
}
