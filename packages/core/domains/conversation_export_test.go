package domains

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestConversationExportsFullPublicTranscriptAndHonorsAccess(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action == "conversationContext" {
			return j.New("executionHost", "export-test", "running", []any{}), nil
		}
		return nil, nil
	})
	defer h.Close()
	request := func(method, path, user string, value any) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, bytes.NewReader(j.Encode(value))), user, false) {
			t.Fatal("unowned route", path)
		}
		return w
	}
	created := request("POST", "/api/sessions", "user-1", j.New("name", "Shared conversation"))
	if created.Code != 201 {
		t.Fatal(created.Code, created.Body.String())
	}
	value, err := j.Decode(created.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	id := stringValue(value.(*j.Object).Get("id"))
	path := "/api/sessions/" + id
	for i := 0; i < 14; i++ {
		role, content := "user", any("Earlier message "+j.String(float64(i)))
		if i%2 != 0 {
			role = "assistant"
			content = j.New("version", float64(2), "parts", []any{
				j.New("type", "text", "text", "<think>PRIVATE_REASONING</think>Public response "+j.String(float64(i))),
				j.New("type", "tool_result", "id", "secret", "name", "secret", "result", "PRIVATE_TOOL_RESULT"),
			})
		}
		w := request("POST", path+"/messages", "user-1", j.New("role", role, "content", content))
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	stored := filepath.Join(root, "users/user-1/chats", id+".md")
	before, err := os.ReadFile(stored)
	if err != nil {
		t.Fatal(err)
	}
	for _, format := range []string{"markdown", "pdf"} {
		w := request("GET", path+"/export?format="+format, "user-1", nil)
		if w.Code != 200 {
			t.Fatal(format, w.Code, w.Body.String())
		}
		if w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Header().Get("Content-Disposition"), "attachment;") {
			t.Fatal(w.Header())
		}
		if format == "markdown" {
			text := w.Body.String()
			if !strings.Contains(text, "Earlier message 0") || !strings.Contains(text, "Public response 13") || strings.Contains(text, "PRIVATE_") {
				t.Fatal(text)
			}
			if !strings.Contains(w.Header().Get("Content-Type"), "text/markdown") || !strings.Contains(w.Header().Get("Content-Disposition"), ".md") {
				t.Fatal(w.Header())
			}
		} else if !bytes.HasPrefix(w.Body.Bytes(), []byte("%PDF-")) || w.Header().Get("Content-Type") != "application/pdf" {
			t.Fatal("invalid PDF download")
		}
	}
	if w := request("GET", path+"/export?format=%20MARKDOWN%20", "user-1", nil); w.Code != 200 || !strings.Contains(w.Header().Get("Content-Disposition"), "clara-chat-shared-conversation.md") {
		t.Fatal(w.Code, w.Header(), w.Body.String())
	}
	after, _ := os.ReadFile(stored)
	if !bytes.Equal(before, after) {
		t.Fatal("export modified canonical history")
	}
	for _, check := range []struct {
		user, suffix string
		status       int
	}{{"", "pdf", 401}, {"user-2", "pdf", 404}, {"user-1", "unknown", 400}} {
		w := request("GET", path+"/export?format="+check.suffix, check.user, nil)
		if w.Code != check.status {
			t.Fatal(check, w.Code, w.Body.String())
		}
	}
	if w := request("POST", path+"/privacy", "user-1", j.New("password", "secret")); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, format := range []string{"markdown", "pdf"} {
		if w := request("GET", path+"/export?format="+format, "user-1", nil); w.Code != 423 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if w := request("POST", path+"/unlock", "user-1", j.New("password", "secret")); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := request("GET", path+"/export?format=markdown", "user-1", nil); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	// A damaged record must never produce an apparently successful empty download.
	if err := os.WriteFile(stored, []byte("damaged saved history"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := request("GET", path+"/export?format=markdown", "user-1", nil); w.Code < 500 || w.Header().Get("Content-Disposition") != "" {
		t.Fatal(w.Code, w.Body.String())
	}
}
