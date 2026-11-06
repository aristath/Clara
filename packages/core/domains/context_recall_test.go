package domains

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func recallFixture(t *testing.T) (*Handler, *j.Object) {
	t.Helper()
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	t.Cleanup(h.Close)
	fields := j.New("directory", filepath.Join(root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Example")
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create", "now", float64(1000)))); err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"First source", "Second source"} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", text, "requestId", text, "now", float64(2000)))); err != nil {
			t.Fatal(err)
		}
	}
	fields.Set("settings", j.New("memoryContext", j.New("enabled", true)))
	return h, fields
}

func TestContextRecallUsesCurrentSourcesAndRecoversWithoutChangingTranscript(t *testing.T) {
	h, fields := recallFixture(t)
	var mode atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Messages []string `json:"messages"`
			Owners   []string `json:"owners"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		if strings.Join(input.Owners, ",") != "user-1,clara" {
			t.Error(input.Owners)
		}
		if mode.Load() == 2 {
			http.Error(w, `{"error":"offline"}`, 503)
			return
		}
		results := []any{}
		for _, text := range input.Messages {
			items := []any{j.New("id", "shared", "content", "Fresh "+text)}
			if mode.Load() == 1 {
				items = []any{}
			}
			results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", mode.Load() == 1, "items", items))
		}
		_ = json.NewEncoder(w).Encode(j.New("results", results))
	}))
	defer server.Close()
	objectValue(fields.Get("settings")).Set("songyaBaseUrl", server.URL)
	path := filepath.Join(stringValue(fields.Get("directory")), "chat.md")
	before, _ := os.ReadFile(path)
	value, _, err := h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil {
		t.Fatal(err)
	}
	rows := values(value)
	if len(rows) != 2 || len(values(values(rows[0])[1])) != 1 || len(values(values(rows[1])[1])) != 0 {
		t.Fatal(string(j.Encode(value)))
	}
	if memory := objectValue(values(values(rows[0])[1])[0]); memory.Get("content") != "Fresh Second source" || !memory.Has("score") {
		t.Fatal(string(j.Encode(memory)))
	}
	for _, failure := range []int32{1, 2} {
		mode.Store(failure)
		value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
		if err != nil || !strings.Contains(string(j.Encode(value)), "[Cached Songya recall; refresh is incomplete]") {
			t.Fatal(value, err)
		}
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("recall changed transcript")
	}
	fields.Set("messageIds", []any{float64(1)})
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || strings.Contains(string(j.Encode(value)), "Fresh Second source") {
		t.Fatal("unselected source leaked", value, err)
	}
}

func TestContextRecallDiscardsEditedSourcesAfterProviderReturns(t *testing.T) {
	h, fields := recallFixture(t)
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_ = json.NewEncoder(w).Encode(j.New("results", []any{
			j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", []any{j.New("id", "stale", "content", "Old source memory")}),
			j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", []any{}),
		}))
	}))
	defer server.Close()
	objectValue(fields.Get("settings")).Set("songyaBaseUrl", server.URL)
	done := make(chan any, 1)
	go func() {
		value, _, err := h.contextRecollections(context.Background(), "user-1", fields)
		if err != nil {
			done <- err
		} else {
			done <- value
		}
	}()
	<-started
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	cloned, _ := j.Decode(j.Encode(chat))
	chat = objectValue(cloned)
	objectValue(values(chat.Get("messages"))[1]).Set("content", j.New("version", float64(3), "parts", []any{j.New("type", "text", "text", "Edited source")}))
	reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil)
	close(release)
	if reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	value := <-done
	if err, ok := value.(error); ok {
		t.Fatal(err)
	}
	if strings.Contains(string(j.Encode(value)), "stale") {
		t.Fatal("edited source received stale recall", string(j.Encode(value)))
	}
}

func TestSongyaRecallCancellationAndMalformedResponses(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"results":[{"mode":"semantic","status":"ready","incomplete":false,"items":[{"id":"bad"}]}]}`))
	}))
	defer server.Close()
	settings := j.New("songyaBaseUrl", server.URL)
	if _, err := songyaRecall(context.Background(), "user-1", settings, []any{"source"}); err == nil {
		t.Fatal("incomplete payload accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := songyaRecall(ctx, "user-1", settings, []any{"source"}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
