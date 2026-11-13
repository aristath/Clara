package domains

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeQueueHTTPRetainsAcceptedReceiptsAndProfileIsolation(t *testing.T) {
	entered, release := make(chan struct{}, 1), make(chan struct{})
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, input *j.Object) {
		entered <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("content", "Original answer α🐾"))})))
	})
	t.Cleanup(func() { close(release) })
	call := func(method, path, body, user string, status int) *j.Object {
		t.Helper()
		w := nativePlaybookRequest(t, h, method, path, body, user, false)
		if w.Code != status {
			t.Fatal(method, path, w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return objectValue(value)
	}
	call("POST", "/api/chat/queue", `{"requestId":"original","content":""}`, "user-1", 400)
	body := `{"requestId":"original","content":"Useful input α🐾"}`
	first := objectValue(call("POST", "/api/chat/queue", body, "user-1", 202).Get("message"))
	session := stringValue(first.Get("sessionId"))
	if session == "" {
		t.Fatal(first)
	}
	same := objectValue(call("POST", "/api/chat/queue", body, "user-1", 202).Get("message"))
	if first.Get("id") != same.Get("id") || first.Get("sessionId") != same.Get("sessionId") {
		t.Fatal("Lost-reply retry accepted a second message", first, same)
	}
	call("POST", "/api/chat/queue", `{"requestId":"original","content":"different"}`, "user-1", 409)
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("Accepted queue never reached the controlled model")
	}
	state := call("GET", "/api/chat/queue?sessionId="+session, "", "user-1", 200)
	if len(values(state.Get("messages"))) != 1 || objectValue(state.Get("run")).Get("id") == nil || state.Get("historyRevision") == nil {
		t.Fatal("Queue lost current state", state)
	}
	call("GET", "/api/chat/queue?sessionId="+session, "", "user-2", 404)
	originalSteer := string(j.Encode(j.New("sessionId", session, "requestId", "original", "content", "Useful input α🐾")))
	acceptedMessage := objectValue(values(state.Get("messages"))[0]).Get("messageId")
	if reply := call("POST", "/api/chat/steer", originalSteer, "user-1", 202); acceptedMessage == nil || reply.Get("messageId") != acceptedMessage || reply.Get("queued") != false {
		t.Fatal("original request was admitted again as a steer", reply, first)
	}
	steerBody := string(j.Encode(j.New("sessionId", session, "requestId", "steer-original", "content", "Continue carefully")))
	steerID := call("POST", "/api/chat/steer", steerBody, "user-1", 202).Get("messageId")
	state = call("GET", "/api/chat/queue?sessionId="+session, "", "user-1", 200)
	if len(values(state.Get("pendingSteerIds"))) != 1 {
		t.Fatal("Steering was not retained", state)
	}
	runID := objectValue(state.Get("run")).Get("id")
	live := func(command string, fields ...any) *j.Object {
		t.Helper()
		reply := h.liveRuns.Call(context.Background(), j.New("command", command, "userId", "user-1", "id", runID).Merge(j.New(fields...)))
		if reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
		return reply
	}
	drained := values(live("drain", "callId", "native-delivery").Get("value"))
	if len(drained) != 1 || objectValue(drained[0]).Get("messageId") != steerID {
		t.Fatal("steering delivery lost original identity", drained)
	}
	if reply := call("POST", "/api/chat/steer", steerBody, "user-1", 202); reply.Get("messageId") != steerID {
		t.Fatal("in-flight retry changed steer identity", reply)
	}
	state = call("GET", "/api/chat/queue?sessionId="+session, "", "user-1", 200)
	if len(values(state.Get("pendingSteerIds"))) != 1 {
		t.Fatal("draining discarded the pending delivery receipt", state)
	}
	if next := values(live("drain", "callId", "next-delivery").Get("value")); len(next) != 0 {
		t.Fatal("in-flight retry delivered steering twice", next)
	}
	live("event", "event", j.New("type", "steer", "deliveredIds", []any{steerID}))
	state = call("GET", "/api/chat/queue?sessionId="+session, "", "user-1", 200)
	if len(values(state.Get("pendingSteerIds"))) != 0 || call("POST", "/api/chat/steer", steerBody, "user-1", 202).Get("messageId") != steerID {
		t.Fatal("accepted steering receipt was lost after delivery", state)
	}
	call("POST", "/api/chat/steer", string(j.Encode(j.New("sessionId", session, "content", ""))), "user-1", 400)
}

func TestQueuedMessageViewCannotReplaceUnreadableAcceptedContentWithEmptyText(t *testing.T) {
	if _, err := queuedMessageView(j.New("content", "{ damaged"), nil); err == nil {
		t.Fatal("Unreadable accepted content became an authoritative empty message")
	}
}

func TestQueueAndLiveRunsIsolateIdenticalCanonicalIdentitiesAcrossProfiles(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	defer h.Close()
	runIDs := []any{}
	for _, user := range []string{"user-1", "user-2"} {
		fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", "same", "now", float64(1000))
		if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create", "name", "Same public ID"))); err != nil {
			t.Fatal(err)
		}
		accepted, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", "same", "content", user, "options", "{}")))
		if err != nil {
			t.Fatal(err)
		}
		planned, err := h.jobCall(user, "queuePlan", j.New("sessionId", "same", "privateEnabled", true))
		if err != nil {
			t.Fatal(err)
		}
		run := objectValue(objectValue(planned).Get("run"))
		runIDs = append(runIDs, run.Get("runId"))
		if input := values(objectValue(run.Get("body")).Get("messages")); len(input) != 1 || !strings.Contains(string(j.Encode(input)), user) {
			t.Fatal("profile received another profile input", user, run)
		}
		reply := h.liveRuns.Call(context.Background(), j.New("command", "create", "userId", user, "id", run.Get("runId"), "directory", fields.Get("directory"), "sessionId", "same"))
		if reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
		rows, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
		if err != nil || len(values(rows)) != 1 || objectValue(values(rows)[0]).Get("id") != objectValue(accepted).Get("id") || objectValue(values(rows)[0]).Get("run_id") != run.Get("runId") {
			t.Fatal("profile receipt crossed ownership", user, rows, err)
		}
	}
	if runIDs[0] == nil || runIDs[0] == runIDs[1] {
		t.Fatal("independent profile runs shared an execution identity", runIDs)
	}
}
