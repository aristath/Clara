package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func titleFixture(t *testing.T) (*Handler, *j.Object) {
	t.Helper()
	h, fields := recallFixture(t)
	h.effect = func(context.Context, string, string, any) (any, error) { return nil, nil }
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(chat.Get("metadata")).Set("name_source", "pending")
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	return h, fields
}

func TestNativeChatTitleUsesSelectedModelAndPreservesManualRename(t *testing.T) {
	for _, rename := range []bool{false, true} {
		t.Run(fmt.Sprint(rename), func(t *testing.T) {
			h, fields := titleFixture(t)
			var calls atomic.Int32
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				input, err := body(r)
				if err != nil {
					t.Error(err)
					return
				}
				if input.Get("model") != "selected-model" || input.Get("temperature") != 0.2 || input.Get("max_tokens") != float64(32) || objectValue(input.Get("chat_template_kwargs")).Get("enable_thinking") != false || r.Header.Get("x-inference-priority") != "background" {
					t.Error(string(j.Encode(input)), r.Header)
				}
				messages := values(input.Get("messages"))
				if len(messages) != 2 || objectValue(messages[0]).Get("content") != chatTitlePrompt {
					t.Error(string(j.Encode(input)))
				}
				if rename {
					if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "session-update", "now", float64(3000), "changes", j.New("name", "My manual title")))); err != nil {
						t.Error(err)
					}
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"### Chat title: Garden Planning\"}}]}\n\ndata: [DONE]\n\n")
			})))
			defer provider.Close()
			input := j.New("domain", "chat-background", "command", "title", "user", "user-1", "directory", fields.Get("directory"), "sessionId", "chat", "callId", "title-call", "client", j.New("baseURL", provider.URL, "priority", "normal"), "model", "selected-model")
			reply := h.chatTitle(context.Background(), input)
			if reply.Has("error") || calls.Load() != 1 {
				t.Fatal(string(j.Encode(reply)), calls.Load())
			}
			want := "Garden Planning"
			if rename {
				want = "My manual title"
				if reply.Get("result") != nil {
					t.Fatal(string(j.Encode(reply)))
				}
			} else if reply.Get("result") != want {
				t.Fatal(string(j.Encode(reply)))
			}
			chat, err := h.contextDocument(fields)
			if err != nil || objectValue(chat.Get("metadata")).Get("name") != want {
				t.Fatal(chat, err)
			}
		})
	}
}

func TestNativeChatTitleRetainsAcceptedOutputAcrossPublicationRepair(t *testing.T) {
	h, fields := titleFixture(t)
	var calls atomic.Int32
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Accepted Model Answer\"}}]}\n\ndata: [DONE]\n\n")
	})))
	defer provider.Close()
	var retained *j.Object
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" {
			pending := objectValue(objectValue(args).Get("pending"))
			if pending.Get("domain") == "chat-background" && pending.Has("titleRaw") {
				retained = j.Clone(pending).(*j.Object)
				return nil, errors.New("temporary publication outage")
			}
		}
		return nil, nil
	}
	input := j.New("domain", "chat-background", "command", "title", "user", "user-1", "directory", fields.Get("directory"), "sessionId", "chat", "callId", "title-call",
		"client", j.New("baseURL", provider.URL), "model", "selected-model")
	reply := h.chatTitle(context.Background(), input)
	if reply.Get("next") == nil || retained.Get("titleRaw") != "Accepted Model Answer" || calls.Load() != 1 {
		t.Fatal(string(j.Encode(reply)), retained, calls.Load())
	}
	chat, err := h.contextDocument(fields)
	if err != nil || objectValue(chat.Get("metadata")).Get("name_source") != "pending" {
		t.Fatal("failed publication changed the title", chat, err)
	}
	wake := thinkingWakeFixture(h)
	h.effect = func(_ context.Context, action, _ string, _ any) (any, error) {
		if action == "conversationChanges" {
			t.Error("Title publication delegated to Node")
		}
		return nil, nil
	}
	reply = h.chatTitle(context.Background(), objectValue(reply.Get("next")))
	if reply.Has("error") || reply.Get("result") != "Accepted Model Answer" || calls.Load() != 1 || wake() != 1 {
		t.Fatal(string(j.Encode(reply)), calls.Load(), wake())
	}
	chat, err = h.contextDocument(fields)
	if err != nil || objectValue(chat.Get("metadata")).Get("name") != "Accepted Model Answer" || objectValue(chat.Get("metadata")).Get("name_source") != "generated" {
		t.Fatal(chat, err)
	}
}

func TestNativeChatTitleDoesNotReplayInterruptedModel(t *testing.T) {
	h, fields := titleFixture(t)
	reply := h.chatTitle(context.Background(), j.New("domain", "chat-background", "command", "title", "user", "user-1", "directory", fields.Get("directory"), "sessionId", "chat", "callId", "title-call", "modelStarted", true,
		"client", j.New("baseURL", "http://must-never-be-called.invalid")))
	if reply.Has("error") || reply.Get("result") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
}
