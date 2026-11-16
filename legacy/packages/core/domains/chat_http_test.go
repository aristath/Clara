package domains

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestChatPOSTOwnsAdmissionWithoutDispatchingInvalidInput(t *testing.T) {
	for _, sample := range []struct {
		name, user, body, message string
		status                    int
	}{
		{"unauthenticated", "", `{"messages":[]}`, "Login required", 401},
		{"invalid-json", "user-1", `{`, "Invalid JSON", 400},
		{"missing-messages", "user-1", `{}`, "messages must be an array", 400},
		{"invalid-messages", "user-1", `{"messages":"wrong"}`, "messages must be an array", 400},
		{"missing-session", "user-1", `{"messages":[],"sessionId":"missing"}`, "Session not found", 404},
		{"invalid-anchor", "user-1", `{"messages":[],"sessionId":"missing","newThoughtMessageId":0}`, "A new thought requires a session and a positive message ID", 400},
		{"foreign-selectors", "user-1", `{"messages":[],"sessionId":"missing","user":"user-2","directory":"/foreign","executionHost":"foreign","source":{"root":"/foreign"}}`, "Session not found", 404},
	} {
		t.Run(sample.name, func(t *testing.T) {
			app, err := filepath.Abs("../../..")
			if err != nil {
				t.Fatal(err)
			}
			h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, value any) (any, error) {
				if user != "user-1" {
					t.Error("public input selected another profile", user)
				}
				if action == "jobProvider" {
					input := objectValue(value)
					if input.Get("command") != "list" || input.Get("host") == "foreign" {
						t.Error("invalid public input reached physical execution", input)
					}
					return j.New("host", "public-chat-fixture", "calls", []any{}), nil
				}
				if action != "domainObservations" {
					t.Error("invalid public input dispatched application work", action)
				}
				return j.New(), nil
			})
			t.Cleanup(h.Close)
			if err := os.MkdirAll(filepath.Join(h.root, "users/user-1/chats"), 0700); err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			if !h.Serve(response, httptest.NewRequest("POST", "/api/chat", strings.NewReader(sample.body)), sample.user, false) {
				t.Fatal("native POST admission fell through to the legacy application")
			}
			value, err := j.Decode(response.Body.Bytes())
			if err != nil || response.Code != sample.status || objectValue(value).Get("message") != sample.message {
				t.Fatal("public admission changed", response.Code, response.Body.String(), err)
			}
		})
	}
}

func TestChatHTTPAdmissionKeepsUnavailableHistoryDistinctFromMissing(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, _ string, _ string, _ any) (any, error) { return j.New(), nil })
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users/user-1/chats")
	if _, err := h.conversationMutation(context.Background(), "user-1", j.New("directory", directory, "sessionId", "chat", "userId", "user-1", "name", "Original"), "create"); err != nil {
		t.Fatal(err)
	}
	input := j.New("sessionId", "chat", "messages", []any{})
	if _, err := h.prepareChatRequest("user-1", input); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory, directory+".offline"); err != nil {
		t.Fatal(err)
	}
	_, err := h.prepareChatRequest("user-1", input)
	var denied failure
	if err == nil || errors.As(err, &denied) && denied.status == 404 {
		t.Fatal("unavailable known history became missing", err)
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("admission recreated unavailable storage", err)
	}
	if err := os.Rename(directory+".offline", directory); err != nil {
		t.Fatal(err)
	}
	if _, err := h.prepareChatRequest("user-1", input); err != nil {
		t.Fatal("restored original history did not recover", err)
	}
	if _, err := h.prepareChatRequest("user-2", input); !errors.As(err, &denied) || denied.status != 404 {
		t.Fatal("foreign profile exposed the original chat", err)
	}
}
