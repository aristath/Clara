package domains

import (
	"fmt"
	"net/http"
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
	call("POST", "/api/chat/steer", string(j.Encode(j.New("sessionId", session, "requestId", "steer-original", "content", "Continue carefully"))), "user-1", 202)
	state = call("GET", "/api/chat/queue?sessionId="+session, "", "user-1", 200)
	if len(values(state.Get("pendingSteerIds"))) != 1 {
		t.Fatal("Steering was not retained", state)
	}
	call("POST", "/api/chat/steer", string(j.Encode(j.New("sessionId", session, "content", ""))), "user-1", 400)
}

func TestQueuedMessageViewCannotReplaceUnreadableAcceptedContentWithEmptyText(t *testing.T) {
	if _, err := queuedMessageView(j.New("content", "{ damaged"), nil); err == nil {
		t.Fatal("Unreadable accepted content became an authoritative empty message")
	}
}
