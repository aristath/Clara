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
			if phase.Load() < 3 {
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
		known := []any{}
		if phase.Load() >= 4 {
			known = append(known, j.New("id", "shared", "status", "missing"))
		}
		_ = json.NewEncoder(w).Encode(j.New("results", results, "known", known))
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
	if err != nil || len(lookup(value, 3)) != 2 || objectValue(lookup(value, 3)[1]).Get("content") != "Corrected record" {
		t.Fatal("correction was not appended at the current interaction", value, err)
	}
	if block := chatcontext.Recollection(nil, objectValue(lookup(value, 2)[0])); !j.DeepEqual(original, block) {
		t.Fatal("correction rewrote the cached prefix", block)
	}
	phase.Store(3)
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(lookup(value, 2)) != 1 || len(lookup(value, 3)) != 2 {
		t.Fatal("ranked omission changed emitted evidence", value, err)
	}
	phase.Store(4)
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(lookup(value, 3)) != 3 || objectValue(lookup(value, 3)[2]).Get("retracted") != true {
		t.Fatal("confirmed deletion did not append a retraction", value, err)
	}
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(lookup(value, 3)) != 3 {
		t.Fatal("repeated deletion duplicated the retraction", value, err)
	}
	if block := chatcontext.Recollection(nil, objectValue(lookup(value, 2)[0])); !j.DeepEqual(original, block) {
		t.Fatal("deletion rewrote the prefix", block)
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
	value, state, err := h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil {
		t.Fatal(err)
	}
	rows := values(value)
	if len(rows) != 2 || len(values(values(rows[0])[1])) != 0 || len(values(values(rows[1])[1])) != 1 {
		t.Fatal(string(j.Encode(value)))
	}
	if memory := objectValue(values(values(rows[1])[1])[0]); memory.Get("content") != "Fresh Second source" || !memory.Has("score") {
		t.Fatal(string(j.Encode(memory)))
	}
	originalValue := string(j.Encode(value))
	checkpoint := h.conversations.Checkpoint()
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", nil)
	t.Cleanup(replacement.Close)
	replacement.conversations.Observe(checkpoint)
	h = replacement
	fields.Set("recallState", state)
	for _, failure := range []int32{1, 2} {
		mode.Store(failure)
		value, state, recallErr := h.contextRecollections(context.Background(), "user-1", fields)
		if recallErr != nil || string(j.Encode(value)) != originalValue || stringValue(state.Get("notice")) == "" {
			t.Fatal(value, err)
		}
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("recall changed transcript")
	}
	fields.Set("messageIds", []any{float64(1)})
	value, _, err = h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || !strings.Contains(string(j.Encode(value)), "Fresh Second source") {
		t.Fatal("retained memory disappeared when its source left recent history", value, err)
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	cloned, _ := j.Decode(j.Encode(chat))
	chat = objectValue(cloned)
	objectValue(values(chat.Get("messages"))[1]).Set("content", j.New("version", float64(3), "parts", []any{j.New("type", "text", "text", "A different subject")}))
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	value, _, err = h.contextRecollections(t.Context(), "user-1", fields)
	if err != nil || strings.Contains(string(j.Encode(value)), "Fresh Second source") {
		t.Fatal("provider outage retained evidence for an edited source", value, err)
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

func TestContextRecallAppendsUpdatesAfterCurrentToolCarrier(t *testing.T) {
	h, fields := recallFixture(t)
	var corrected atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct{ Messages []string }
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		content := "Original record"
		if corrected.Load() {
			content = "Corrected after tool"
		}
		results := []any{}
		for range input.Messages {
			results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", []any{j.New("id", "shared", "content", content)}))
		}
		_ = json.NewEncoder(w).Encode(j.New("results", results))
	}))
	defer server.Close()
	objectValue(fields.Get("settings")).Set("songyaBaseUrl", server.URL)
	original, _, err := h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil {
		t.Fatal(err)
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	cloned, _ := j.Decode(j.Encode(chat))
	chat = objectValue(cloned)
	carrier := j.New("id", float64(3), "session_id", "chat", "role", "assistant", "created_at", float64(3000), "state", "streaming", "content", j.New("version", float64(3), "parts", []any{}))
	chat.Set("messages", append(values(chat.Get("messages")), carrier))
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Get("error") != nil {
		t.Fatal(reply)
	}
	fields.Set("appendAfter", float64(3))
	corrected.Store(true)
	value, state, err := h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || len(values(value)) != 3 {
		t.Fatal(value, err)
	}
	oldRows := values(original)
	rows := values(value)
	if !j.DeepEqual(oldRows[0], rows[0]) || !j.DeepEqual(oldRows[1], rows[1]) {
		t.Fatal("tool correction rewrote earlier rows", value)
	}
	if pair := values(rows[2]); pair[0] != float64(3) || objectValue(values(pair[1])[0]).Get("update") != true {
		t.Fatal("update not attached after tool carrier", value)
	}
	chat, err = h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	cloned, _ = j.Decode(j.Encode(chat))
	chat = objectValue(cloned)
	carrier = objectValue(values(chat.Get("messages"))[2])
	carrier.Set("state", "final")
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Get("error") != nil {
		t.Fatal(reply)
	}
	h.recalls = nil
	fields.Set("recallState", state)
	again, _, err := h.contextRecollections(context.Background(), "user-1", fields)
	if err != nil || !j.DeepEqual(value, again) {
		t.Fatal("finalization moved or duplicated update", again, err)
	}
}

func TestContextRecallCleansOnlyBeforeANewUserMessagesRetrieval(t *testing.T) {
	h, fields := recallFixture(t)
	var phase atomic.Int32
	flatten := func(value any) []any {
		result := []any{}
		for _, row := range values(value) {
			pair := values(row)
			for _, item := range values(pair[1]) {
				result = append(result, objectValue(item))
			}
		}
		return result
	}
	cachedItems := func() []any {
		h.recallMu.Lock()
		defer h.recallMu.Unlock()
		if len(h.recalls) == 0 {
			return nil
		}
		items := []any{}
		for _, batch := range h.recalls[len(h.recalls)-1].memories {
			items = append(items, batch...)
		}
		return items
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		stage := phase.Load()
		if stage == 2 || stage == 4 {
			// This handler is the retrieval/embedding boundary. Cleanup must already
			// be visible before any provider response can add new related records.
			items := cachedItems()
			want := 2
			if stage == 4 {
				want = 3
			}
			if len(items) != want {
				t.Errorf("cleanup was not complete before retrieval: %d items, want %d", len(items), want)
			}
			for _, value := range items {
				item := objectValue(value)
				if item.Get("id") == "withdrawn" || item.Get("content") == "Original record" || item.Get("update") == true {
					t.Error("obsolete evidence reached the new retrieval", item)
				}
			}
		}
		if stage == 4 {
			jsonResponse(w, 503, j.New("error", "Controlled retrieval outage"))
			return
		}
		updated := j.New("id", "shared", "content", "Current record")
		stable := j.New("id", "stable", "content", "Unchanged record")
		items := []any{j.New("id", "shared", "content", "Original record"), j.New("id", "withdrawn", "content", "Withdrawn record"), stable}
		known := []any{}
		if stage == 1 {
			items = []any{updated, stable}
			known = append(known, j.New("id", "withdrawn", "status", "missing"))
		} else if stage >= 2 {
			content := "Newly related record"
			if stage == 3 {
				content = "Updated related record"
			}
			items = []any{j.New("id", "related", "content", content)}
			known = []any{j.New("id", "shared", "status", "current", "item", updated), j.New("id", "stable", "status", "current", "item", stable)}
		}
		results := []any{}
		for range values(input.Get("messages")) {
			results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", items))
		}
		jsonResponse(w, 200, j.New("results", results, "known", known))
	}))
	defer server.Close()
	objectValue(fields.Get("settings")).Set("songyaBaseUrl", server.URL)
	recall := func() (any, *j.Object) {
		t.Helper()
		value, state, err := h.contextRecollections(t.Context(), "user-1", fields)
		if err != nil {
			t.Fatal(err)
		}
		return value, state
	}
	appendMessage := func(role, content string) {
		t.Helper()
		_, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", role, "content", content, "requestId", content, "now", float64(4000))))
		if err != nil {
			t.Fatal(err)
		}
	}
	recall()
	phase.Store(1)
	value, _ := recall()
	if len(flatten(value)) != 5 {
		t.Fatal("response updates did not retain the existing prefix", value)
	}
	beforeReply := j.Clone(flatten(value))
	appendMessage("assistant", "Clara's completed response")
	value, _ = recall()
	if !j.DeepEqual(flatten(value), beforeReply) {
		t.Fatal("assistant completion cleaned the recalled prefix", value)
	}

	appendMessage("user", "My next message")
	phase.Store(2)
	value, state := recall()
	if len(flatten(value)) != 3 || state.Get("userMessageId") != float64(4) {
		t.Fatal("new user message did not clean then append related evidence", value, state)
	}

	// The accepted run carries its boundary through owner replacement. A tool
	// continuation may append an update, but must not clean again for this user.
	h.recalls = nil
	fields.Set("recallState", state)
	phase.Store(3)
	value, _ = recall()
	if len(flatten(value)) != 4 {
		t.Fatal("restored continuation cleaned the prefix a second time", value)
	}

	appendMessage("user", "Another user message during an outage")
	phase.Store(4)
	value, state = recall()
	if len(flatten(value)) != 3 || state.Get("userMessageId") != float64(5) || !strings.Contains(stringValue(state.Get("notice")), "unavailable") {
		t.Fatal("retrieval failure lost cleaned current evidence or its boundary", value, state)
	}
}
