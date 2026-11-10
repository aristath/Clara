package domains

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

func compactFixture(t *testing.T, model func(http.ResponseWriter, *http.Request)) (*chatCompactor, *j.Object) {
	t.Helper()
	h, fields := recallFixture(t)
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "agent-work" {
			return []any{}, nil
		}
		return nil, nil
	}
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(model)))
	t.Cleanup(server.Close)
	configuration := j.New("llmBaseUrl", server.URL, "llmApiKey", "", "chatCompaction", j.New("model", "chosen-compactor", "prompt", "Keep the essential facts.", "recentMessages", 10))
	if reply := h.setting("user-1", "save-device", configuration); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	rows := []any{}
	for i, role := range []string{"user", "assistant", "user"} {
		text := strings.Repeat([]string{"User source. ", "Completed response. ", "Unanswered input. "}[i], 30)
		rows = append(rows, j.New("id", float64(i+1), "session_id", "chat", "role", role, "state", "final", "created_at", float64(i+1), "content", conversations.NormalizeContent(text)))
	}
	chat.Set("messages", rows)
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	c := newChatCompactor(h)
	t.Cleanup(c.stop)
	return c, fields
}

func TestNativeCompactPublicationKeepsSourceAndSettingsGuards(t *testing.T) {
	for _, change := range []string{"source", "recipe", "unavailable"} {
		t.Run(change, func(t *testing.T) {
			var c *chatCompactor
			var fields *j.Object
			c, fields = compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
				switch change {
				case "source":
					chat, err := c.h.contextDocument(fields)
					if err != nil {
						t.Error(err)
						return
					}
					objectValue(values(chat.Get("messages"))[1]).Set("content", conversations.NormalizeContent("Edited while inference was running."))
					if reply := c.h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
						t.Error(string(j.Encode(reply)))
					}
				case "recipe":
					if reply := c.h.setting("user-1", "save-device", j.New("chatCompaction", j.New("model", "new-choice", "prompt", "Changed instructions.", "recentMessages", 10))); reply.Has("error") {
						t.Error(string(j.Encode(reply)))
					}
				case "unavailable":
					c.h.effect = func(context.Context, string, string, any) (any, error) {
						return nil, errors.New("publication unavailable")
					}
				}
				jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Accepted gist."), "finish_reason", "stop")}))
			})
			if err := c.schedule(compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat", through: 2}); err != nil {
				t.Fatal(err)
			}
			err := c.tick(1000)
			if change == "unavailable" {
				if err == nil || len(c.pending) != 1 || c.pending[0].record == nil {
					t.Fatal("accepted gist lost on publication failure", err, c.pending)
				}
				// Repair publication using the already returned record, never a model.
				c.h.effect = func(_ context.Context, action, _ string, _ any) (any, error) {
					if action == "contextProvider" {
						return []any{}, nil
					}
					return nil, nil
				}
				if err := c.tick(301000); err != nil {
					t.Fatal(err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			chat, err := c.h.contextDocument(fields)
			if err != nil {
				t.Fatal(err)
			}
			record := objectValue(values(chat.Get("messages"))[1]).Get("compact")
			if (record != nil) != (change == "unavailable") {
				t.Fatal(string(j.Encode(chat)))
			}
		})
	}
}

func TestNativeCompactWriterConfirmsRetryWithoutChangingRevision(t *testing.T) {
	h, fields := recallFixture(t)
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	message := objectValue(values(chat.Get("messages"))[0])
	record := chatcontext.FinishCompaction(message, settings.ResolveChatCompaction(nil), 1000, nil, nil)
	request := j.New("op", "compact-record", "directory", fields.Get("directory"), "id", "chat", "record", record)
	if reply := h.conversations.Call(request, nil); reply.Has("error") || reply.Get("value") != true {
		t.Fatal(string(j.Encode(reply)))
	}
	first, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	if reply := h.conversations.Call(request, nil); reply.Has("error") || reply.Get("value") != true {
		t.Fatal(string(j.Encode(reply)))
	}
	second, err := h.contextDocument(fields)
	if err != nil || !j.DeepEqual(first, second) {
		t.Fatal("publication retry changed canonical conversation", first, second, err)
	}
}
