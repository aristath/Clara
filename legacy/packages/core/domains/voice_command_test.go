package domains

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestVoiceCommandsPersistOriginalUtteranceAndDoNotRepeatReplyAfterLostAcknowledgement(t *testing.T) {
	var calls atomic.Int64
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		calls.Add(1)
		entered <- struct{}{}
		select {
		case <-release:
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Native voice reply\"}}]}\n\ndata: [DONE]\n\n")
		case <-r.Context().Done():
		}
	})
	defer close(release)
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Voice", "now", 1000)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	delivery := j.New("target", j.New("userId", "user-1", "sessionId", "chat", "clientId", "client", "mode", "wake"), "utteranceId", "original-utterance", "text", "  Actual words  ", "transcriptions", []any{j.New("deviceId", "a", "label", "First", "text", "Actual words"), j.New("deviceId", "b", "label", "Second", "text", "", "error", "Disconnected")})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := h.acceptVoiceCommand(ctx, "user-1", delivery); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("accepted voice command did not start its native reply")
	}
	// Let its application frame settle while its admitted model stays active.
	for {
		h.pendingMu.Lock()
		pending := len(h.pending)
		h.pendingMu.Unlock()
		if pending == 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("voice admission frame did not settle")
		case <-time.After(time.Millisecond):
		}
	}
	if err := h.acceptVoiceCommand(ctx, "user-1", delivery); err != nil {
		t.Fatal(err)
	}
	for {
		h.pendingMu.Lock()
		pending := len(h.pending)
		h.pendingMu.Unlock()
		if pending == 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("duplicate utterance did not settle")
		case <-time.After(time.Millisecond):
		}
	}
	messages, err := h.conversationRead(fields, "messages")
	if err != nil {
		t.Fatal(err)
	}
	users := 0
	for _, value := range values(messages) {
		message := objectValue(value)
		if message.Get("role") == "user" {
			users++
			part := objectValue(values(objectValue(message.Get("content")).Get("parts"))[0])
			if part.Get("source") != "speech" || part.Get("text") != "Actual words" || len(values(part.Get("transcriptions"))) != 2 {
				t.Fatal("speech provenance or alternatives were lost", string(j.Encode(message)))
			}
		}
	}
	if users != 1 || calls.Load() != 1 {
		t.Fatal("lost acknowledgement appended or replied twice", users, calls.Load())
	}
	if err := h.acceptVoiceCommand(ctx, "user-1", delivery.Copy().Merge(j.New("utteranceId", "blank", "text", " \n\t"))); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatal("empty transcript interrupted a pending reply")
	}
}

func TestVoiceCommandsRejectMissingArchivedAndForeignChatsBeforeAppending(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("invalid voice target generated a reply") })
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "archived", "userId", "user-1", "name", "Archived", "now", 1000)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "session-update", "changes", j.New("archived", true)))); err != nil {
		t.Fatal(err)
	}
	foreign := j.New("directory", filepath.Join(h.root, "users/user-2/chats"), "sessionId", "foreign", "userId", "user-2", "name", "Foreign", "now", 1000)
	if _, err := h.conversationState("mutation", foreign.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	for _, session := range []string{"missing", "archived", "foreign"} {
		delivery := j.New("target", j.New("sessionId", session, "userId", "user-1"), "utteranceId", session, "text", "Reject this")
		reply := h.voiceCommand(t.Context(), j.New("domain", "voice-command", "callId", "voice-"+session, "user", "user-1", "delivery", delivery))
		if !reply.Has("error") || !strings.Contains(stringValue(reply.Get("error")), "missing or archived") {
			t.Fatal("invalid voice target was admitted", string(j.Encode(reply)))
		}
	}
}
