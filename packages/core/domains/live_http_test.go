package domains

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestReplayCursorNormalizesEquivalentValues(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		want int
	}{{"", -1}, {"   ", -1}, {"garbage", -1}, {"NaN", -1}, {"Infinity", -1}, {"-1", -1}, {"1.5", -1}, {"9007199254740992", -1}, {"0", 0}, {" 3 ", 3}, {"3.0", 3}, {"1e2", 100}} {
		t.Run(tc.raw, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/api/chat?afterEventIndex="+url.QueryEscape(tc.raw), nil)
			if got := liveAfter(r); got != tc.want {
				t.Fatalf("cursor %q = %d, want %d", tc.raw, got, tc.want)
			}
		})
	}
}

func TestNativeChatGETExpiresReplayWithoutDiscardingEphemeralRunHistory(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	liveSocketCall(t, h, "create", "sessionId", "")
	liveSocketCall(t, h, "text", "text", "Saved answer")
	liveSocketCall(t, h, "finish", "status", "done", "now", float64(time.Now().Add(-11*time.Minute).UnixMilli()))
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", "/api/chat?runId=run", nil), "user-1", false)
	if w.Code != 204 || w.Body.Len() != 0 {
		t.Fatal("expired replay was served", w.Code, w.Body.String())
	}
	record, err := h.liveRuns.EphemeralRecord("user-1", "run")
	if err != nil || record.Get("status") != "done" {
		t.Fatal("expiring replay discarded compact run history", record, err)
	}
}

func TestNativeLiveHTTPReplaysCanonicalEventsAndDisconnectDoesNotCancel(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	call := func(command string, fields ...any) {
		t.Helper()
		reply := h.liveRuns.Call(context.Background(), j.New("command", command, "userId", "user-1", "id", "run").Merge(j.New(fields...)))
		if reply.Has("error") {
			t.Fatal(reply.Get("error"))
		}
	}
	call("create", "sessionId", "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !h.Serve(w, r, "user-1", true) {
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	response, err := http.Get(server.URL + "/_clara/live/run?user=user-1&id=run&events=1")
	if err != nil {
		t.Fatal(err)
	}
	if response.Header.Get("X-Chat-Run-Id") != "run" || response.Header.Get("X-Clara-Chat-Liveness") != "1" {
		t.Fatal("stream metadata missing")
	}
	reader := bufio.NewReader(response.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != "\n" {
		t.Fatal("initial liveness missing", line, err)
	}
	if line, err := reader.ReadString('\n'); err != nil || line != "\n" {
		t.Fatal("quiet transport heartbeat missing", line, err)
	}
	if state, err := h.liveRuns.Snapshot("user-1", "run"); err != nil || len(values(state.Get("streamEvents"))) != 0 {
		t.Fatal("transport heartbeat entered retained model output", state, err)
	}
	response.Body.Close()
	state, err := h.liveRuns.Snapshot("user-1", "run")
	if err != nil || state.Get("aborted") == true || state.Get("status") != "running" {
		t.Fatal("observer disconnect cancelled execution", err)
	}
	call("text", "text", "Saved answer")
	call("event", "event", j.New("type", "notice", "text", "Notice"))
	call("finish", "status", "done")
	response, err = http.Get(server.URL + "/api/chat?runId=run&afterEventIndex=0")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	wire := string(data)
	if response.StatusCode != 200 || strings.Contains(wire, "Saved answer") || !strings.Contains(wire, `"eventIndex":1`) || !strings.Contains(wire, `"text":"Notice"`) || !strings.HasSuffix(wire, "{\"type\":\"stream_end\"}\n") {
		t.Fatal("reconnect cursor or terminal marker changed", response.StatusCode, wire)
	}
}

func TestNativeActivityProducerWaitsForInternalAcceptanceAndDedupePreservesTransientMode(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	input := func(command string, fields ...any) *j.Object {
		return j.New("domain", "activity", "user", "user-1", "request", j.New("command", command).Merge(j.New(fields...)))
	}
	opened := h.privateCall(input("subscribe"))
	id := stringValue(objectValue(opened.Get("result")).Get("id"))
	sub := h.activity.subscription("user-1", id)
	defer sub.close()
	finished := make(chan *j.Object, 1)
	go func() {
		finished <- h.publishRunActivity(h.done, "user-1", "accepted-job", j.New("type", "media.creation.completed", "userId", "user-1"), false)
	}()
	select {
	case <-sub.wake:
	case <-time.After(3 * time.Second):
		t.Fatal("native consumer did not wake")
	}
	events := sub.drain()
	if len(events) != 1 || len(h.activity.recent("user-1", 0)) != 0 {
		t.Fatal("transient delivery entered replay history")
	}
	select {
	case <-finished:
		t.Fatal("producer was released before its internal consumer accepted the event")
	default:
	}
	envelope := objectValue(events[0])
	h.privateCall(input("ack", "id", id, "seq", envelope.Get("seq")))
	select {
	case published := <-finished:
		if published.Get("seq") != envelope.Get("seq") {
			t.Fatal("acknowledgement changed identity")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("native acceptance did not release publication")
	}
	replayed := h.publishRunActivity(h.done, "user-1", "accepted-job", j.New("type", "duplicate"), false)
	if replayed.Get("seq") != envelope.Get("seq") || contextNumber(h.activity.state().Get("last")) != 1 {
		t.Fatal("lost reply repeated activity publication")
	}
	h.forgetRunActivity("user-1", "accepted-job")
}

func TestNativeActivityHTTPUsesLastEventIDAndRejectsUnauthenticatedPrivateReaders(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	h.activity.emit(j.New("type", "before", "userId", "user-1"), true)
	h.activity.emit(j.New("type", "after", "userId", "user-1"), true)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", false) }))
	defer server.Close()
	request, _ := http.NewRequest("GET", server.URL+"/api/activity/stream", nil)
	request.Header.Set("Last-Event-ID", "1")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(response.Body)
	var first string
	connected := false
	for scanner.Scan() {
		if scanner.Text() == ": connected" {
			connected = true
		}
		if strings.HasPrefix(scanner.Text(), "id: ") {
			first = scanner.Text()
			break
		}
	}
	response.Body.Close()
	if !connected || first != "id: 2" {
		t.Fatal("Last-Event-ID replay changed", first)
	}
	response, err = http.Get(server.URL + "/api/activity/stream?since=nope")
	if err != nil {
		t.Fatal(err)
	}
	scanner = bufio.NewScanner(response.Body)
	first = ""
	for scanner.Scan() {
		if strings.HasPrefix(scanner.Text(), "id: ") {
			first = scanner.Text()
			break
		}
	}
	response.Body.Close()
	if first != "id: 1" {
		t.Fatal("an unusable cursor hid retained activity instead of recovering", first)
	}
	response, err = http.Get(server.URL + "/_clara/live/run?user=user-1&id=run")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 401 {
		t.Fatal("private native observer accepted a public request")
	}
}
