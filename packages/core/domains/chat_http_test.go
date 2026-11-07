package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Expected admission and launch data were captured by executing the committed
// TS route with controlled store/runner seams, before porting this boundary.
func TestChatHTTPAdmissionMatchesCapturedPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/chat-http-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range values(objectValue(fixture).Get("cases")) {
		sample := objectValue(value)
		t.Run(stringValue(sample.Get("name")), func(t *testing.T) {
			h := New(t.TempDir(), t.TempDir(), "user-1", nil)
			t.Cleanup(h.Close)
			facts := objectValue(sample.Get("facts"))
			directory := filepath.Join(h.root, "users/user-1/chats")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if facts.Get("missing") != true {
				meta := j.New()
				if facts.Get("internal") == true {
					meta.Set("system", j.New("kind", "worker", "jobId", "parent", "ownerUserId", "user-1"))
				}
				if facts.Get("locked") == true {
					meta.Set("privacy", j.New("private", true))
				}
				metadata := j.New("format", 2, "id", "chat", "name", "Chat", "name_source", "manual", "created_at", 1000, "updated_at", 1000, "agent_id", nil, "archived_at", nil, "meta", meta)
				if facts.Get("archived") == true {
					metadata.Set("archived_at", 1000)
				}
				messages := []any{}
				if last := objectValue(facts.Get("last")); last != nil {
					messages = append(messages, last.Copy().Merge(j.New("session_id", "chat", "created_at", 1000, "content", conversations.NormalizeContent("Original response"))))
				}
				reply := h.conversations.Call(j.New("op", "write", "directory", directory, "create", true, "chat", j.New("metadata", metadata, "messages", messages)), nil)
				if reply.Has("error") {
					t.Fatal(reply)
				}
				if facts.Get("busy") == true {
					reply := h.liveRuns.Call(context.Background(), j.New("command", "create", "userId", "user-1", "sessionId", "chat", "id", "busy", "directory", directory))
					if reply.Has("error") {
						t.Fatal(reply)
					}
				}
			}
			prepared, err := h.prepareChatRequest("user-1", objectValue(sample.Get("input")))
			if sample.Get("status") != float64(200) {
				var denied failure
				if !errors.As(err, &denied) || denied.status != int(contextNumber(sample.Get("status"))) || denied.message != objectValue(sample.Get("body")).Get("message") {
					t.Fatal("HTTP admission changed", err, sample)
				}
				return
			}
			calls := values(sample.Get("calls"))
			launch := objectValue(calls[len(calls)-1])
			if err != nil || !j.DeepEqual(prepared, launch.Get("body")) {
				t.Fatal("launch options changed", prepared, err, launch)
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
