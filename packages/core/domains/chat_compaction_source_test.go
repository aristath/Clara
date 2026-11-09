package domains

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeCompactorPublishesMultipartSourceOnce(t *testing.T) {
	for _, kind := range []string{"image", "video"} {
		t.Run(kind, func(t *testing.T) {
			var calls atomic.Int32
			c, fields := compactFixture(t, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Accepted summary."), "finish_reason", "stop")}))
			})
			chat, err := c.h.contextDocument(fields)
			if err != nil {
				t.Fatal(err)
			}
			message := objectValue(values(chat.Get("messages"))[1])
			// Existing Markdown records can preserve an order different from the
			// model boundary's normalization, without changing their meaning.
			message.Set("content", j.New("version", 2, "parts", []any{
				j.New("type", "text", "text", strings.Repeat("Keep the original source and save its summary. ", 20)),
				j.New("type", "tool_call", "id", "call", "name", "generate", "args", j.New()),
				j.New("type", "tool_result", "id", "call", "name", "generate", "result", "Done"),
				j.New("type", kind, "assetId", "asset", "mimeType", kind+"/test", "filename", "asset", "url", "/api/assets/asset", "sizeBytes", 12, "source", "generated", "width", 32, "height", 32, "alt", "Reference"),
			}))
			chat.Set("messages", []any{message})
			if reply := c.h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			chat, err = c.h.contextDocument(fields)
			if err != nil {
				t.Fatal(err)
			}
			original := objectValue(values(chat.Get("messages"))[0])
			normalized := original.Copy().Merge(j.New("content", conversations.NormalizeContent(original.Get("content"))))
			if !j.DeepEqual(original.Get("content"), normalized.Get("content")) || chatcontext.CompactSource(original) == chatcontext.CompactSource(normalized) {
				t.Fatalf("fixture must preserve equivalent content with a distinct serialized source: equivalent=%t sameSource=%t", j.DeepEqual(original.Get("content"), normalized.Get("content")), chatcontext.CompactSource(original) == chatcontext.CompactSource(normalized))
			}
			entry := compactEntry{user: "user-1", directory: stringValue(fields.Get("directory")), session: "chat", through: 2}
			if err := c.schedule(entry); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				if err := c.tick(1000); err != nil {
					t.Fatal(err)
				}
			}
			chat, err = c.h.contextDocument(fields)
			if err != nil {
				t.Fatal(err)
			}
			stored := objectValue(values(chat.Get("messages"))[0])
			record := objectValue(stored.Get("compact"))
			if calls.Load() != 1 || record == nil || chatcontext.ReadCompactRecord(record, stored, nil) == nil || len(c.pending) != 0 {
				t.Fatalf("accepted summary was not saved and reused: calls=%d saved=%t pending=%d", calls.Load(), record != nil, len(c.pending))
			}
			if !j.DeepEqual(original.Get("content"), stored.Get("content")) || objectValue(values(record.Get("segments"))[0]).Get("text") != "Accepted summary." {
				t.Fatal("summary publication changed the source or lost the accepted output")
			}
		})
	}
}
