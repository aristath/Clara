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

	chatcontext "github.com/aristath/go-chat-context"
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
	counter := httptest.NewServer(withTestTokenizer(http.NotFoundHandler()))
	t.Cleanup(counter.Close)
	fields.Set("tokenClient", j.New("baseURL", counter.URL+"/v1", "apiKey", "fixture", "priority", "normal", "idleTimeoutMs", 0))
	fields.Set("settings", j.New("memoryContext", j.New("enabled", true)))
	return h, fields
}

func TestContextRecallKeepsExistingBlocksAndAppendsNewEvidence(t *testing.T) {
	h, fields := recallFixture(t)
	var phase atomic.Int32
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Messages []string `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		results := []any{}
		for _, text := range input.Messages {
			items := []any{}
			if phase.Load() != 3 {
				content := "Unchanged record"
				if phase.Load() == 2 {
					content = "Corrected record"
				}
				items = append(items, j.New("id", "shared", "content", content, "score", float64(phase.Load())/10+0.5))
			}
			if phase.Load() > 0 && text == "First source" {
				// Even evidence newly found through old history belongs in the new suffix.
				items = append(items, j.New("id", "new", "content", "Newly discovered evidence"))
			}
			results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", items))
		}
		_ = json.NewEncoder(w).Encode(j.New("results", results))
	})))
	defer server.Close()
	objectValue(fields.Get("settings")).Set("songyaBaseUrl", server.URL)
	lookup := func(value any, source float64) []any {
		for _, row := range values(value) {
			pair := values(row)
			if pair[0] == source {
				return values(pair[1])
			}
		}
		return nil
	}
	value, state, err := h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(lookup(value, 2)) != 1 {
		t.Fatal(value, err)
	}
	original := chatcontext.Recollection(float64(2), objectValue(lookup(value, 2)[0]))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", "Third source", "requestId", "third", "now", float64(3000)))); err != nil {
		t.Fatal(err)
	}
	// Exercise restored run state as well as the process-local cache.
	h.recalls = nil
	fields.Set("recallState", state)
	phase.Store(1)
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(lookup(value, 2)) != 1 || len(lookup(value, 3)) != 1 || len(lookup(value, 1)) != 0 {
		t.Fatal(value, err)
	}
	if block := chatcontext.Recollection(float64(2), objectValue(lookup(value, 2)[0])); !j.DeepEqual(original, block) {
		t.Fatal("unchanged memory moved or its relevance changed", original, block)
	}
	if objectValue(lookup(value, 3)[0]).Get("id") != "new" {
		t.Fatal("new evidence was inserted into earlier history", value)
	}
	phase.Store(2)
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || objectValue(lookup(value, 2)[0]).Get("content") != "Corrected record" {
		t.Fatal("record correction was hidden", value, err)
	}
	phase.Store(3)
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(lookup(value, 2)) != 0 || len(lookup(value, 3)) != 1 {
		t.Fatal("complete recall retained removed evidence", value, err)
	}
}

func TestContextRecallUsesCurrentSourcesAndRecoversWithoutChangingTranscript(t *testing.T) {
	h, fields := recallFixture(t)
	var mode atomic.Int32
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
	})))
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
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_ = json.NewEncoder(w).Encode(j.New("results", []any{
			j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", []any{j.New("id", "stale", "content", "Old source memory")}),
			j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", []any{}),
		}))
	})))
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
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"results":[{"mode":"semantic","status":"ready","incomplete":false,"items":[{"id":"bad"}]}]}`))
	})))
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
