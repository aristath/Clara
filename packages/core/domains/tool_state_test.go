package domains

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestStateToolsMatchActualTypeScriptFilesAndResults(t *testing.T) {
	data, err := os.ReadFile("testdata/state-tool-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(value)
		name := stringValue(row.Get("name"))
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			directory := filepath.Join(root, "users", "user-1", "chats")
			topics := filepath.Join(root, "subconscious-topics")
			h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				switch action {
				case "domainObservations":
					return nil, nil
				case "conversationChanges":
					return nil, nil
				}
				return nil, fmt.Errorf("Unexpected callback %s", action)
			})
			defer h.Close()
			reloads := thinkingWakeFixture(h)
			if name == "chat_follow_up" {
				h.liveRuns.Restore(objectValue(row.Get("run")).Copy().Merge(j.New("userId", "user-1", "sessionId", objectValue(row.Get("context")).Get("sessionId"))))
			}
			if name == "subconscious_topics" {
				if err := os.MkdirAll(topics, 0700); err != nil {
					t.Fatal(err)
				}
				for _, file := range objectValue(row.Get("before")).Keys() {
					if err := os.WriteFile(filepath.Join(topics, file), []byte(stringValue(objectValue(row.Get("before")).Get(file))), 0600); err != nil {
						t.Fatal(err)
					}
				}
			} else if name == "notify_user" {
				if err := os.MkdirAll(directory, 0700); err != nil {
					t.Fatal(err)
				}
				for _, file := range objectValue(row.Get("before")).Keys() {
					if err := os.WriteFile(filepath.Join(directory, file), []byte(stringValue(objectValue(row.Get("before")).Get(file))), 0600); err != nil {
						t.Fatal(err)
					}
				}
			} else {
				if err := os.MkdirAll(directory, 0700); err != nil {
					t.Fatal(err)
				}
				if content := stringValue(row.Get("before")); content != "" {
					id := stringValue(objectValue(row.Get("context")).Get("sessionId"))
					if err := os.WriteFile(filepath.Join(directory, id+".md"), []byte(content), 0600); err != nil {
						t.Fatal(err)
					}
				}
			}
			args := objectValue(row.Get("args"))
			if row.Get("mode") == "registry" {
				normalized := h.toolRegistry(j.New("op", "prepare", "name", name, "args", args, "user", "user-1"))
				if normalized.Get("error") != nil {
					t.Fatal(string(j.Encode(normalized)))
				}
				args = objectValue(normalized.Get("result"))
			}
			q := j.New("op", name, "args", args, "context", row.Get("context"), "directory", directory, "now", float64(1700000000000), "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", name))
			var reply *j.Object
			if name == "subconscious_topics" {
				reply = h.beginTopicTool(context.Background(), q)
			} else if name == "notify_user" {
				reply = h.beginNotificationTool(context.Background(), q)
			} else {
				reply = h.beginFollowUpTool(context.Background(), q)
			}
			reply = invokeUntilCompleted(t, h, context.Background(), "user-1", name, nil, j.New("next", reply.Get("next")))
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			normalized, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(actual)), topics, "$TOPICS")))
			if err != nil {
				t.Fatal(err)
			}
			if !j.DeepEqual(normalized, row.Get("expected")) {
				t.Fatalf("Got %s; predecessor %s", j.Encode(normalized), j.Encode(row.Get("expected")))
			}
			if name == "subconscious_topics" {
				after := j.New()
				entries, err := os.ReadDir(topics)
				if err != nil {
					t.Fatal(err)
				}
				for _, entry := range entries {
					data, err := os.ReadFile(filepath.Join(topics, entry.Name()))
					if err != nil {
						t.Fatal(err)
					}
					after.Set(entry.Name(), string(data))
				}
				if reloads() != row.Get("reloads") || !j.DeepEqual(after, row.Get("after")) {
					t.Fatalf("Files/native wakes got %s/%v; predecessor %s/%v", j.Encode(after), reloads(), j.Encode(row.Get("after")), row.Get("reloads"))
				}
			} else if name == "notify_user" {
				after := j.New()
				for _, file := range []string{"system_notifications.md", ".message-sequence"} {
					data, err := os.ReadFile(filepath.Join(directory, file))
					if os.IsNotExist(err) {
						continue
					}
					if err != nil {
						t.Fatal(err)
					}
					after.Set(file, string(data))
				}
				if !j.DeepEqual(after, row.Get("after")) {
					t.Fatalf("Canonical notification differs: %s; predecessor %s", j.Encode(after), j.Encode(row.Get("after")))
				}
			} else if id := stringValue(objectValue(row.Get("context")).Get("sessionId")); id != "" {
				bytes, err := os.ReadFile(filepath.Join(directory, id+".md"))
				if err != nil {
					t.Fatal(err)
				}
				if string(bytes) != stringValue(row.Get("after")) {
					t.Fatalf("Canonical document differs:\n%s\npredecessor:\n%s", bytes, row.Get("after"))
				}
			}
		})
	}
}

func TestTopicAcceptedWriteWaitsForTimerRepairWithoutResaving(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	directory := filepath.Join(root, "subconscious-topics")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "garden.md")
	if err := os.WriteFile(path, []byte("Before"), 0600); err != nil {
		t.Fatal(err)
	}
	failed, armed, calls := true, false, 0
	effect := func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && pending.Get("callId") == "accepted-topic" && (armed || pending.Get("stage") == "topic-notify") {
			armed = true
			calls++
			if ctx.Err() != nil {
				t.Error("Accepted publication inherited cancellation")
			}
			if failed {
				return nil, fmt.Errorf("Timer host needs repair")
			}
		}
		return nil, nil
	}
	h := New(root, app, "user-1", effect)
	defer h.Close()
	q := j.New("op", "subconscious_topics", "args", j.New("action", "update", "name", "garden.md", "content", "Accepted"), "callId", "accepted-topic", "toolInvocation", j.New("user", "user-1", "name", "subconscious_topics"))
	prepared := h.beginTopicTool(context.Background(), q)
	accepted := h.InvokeTool(context.Background(), "user-1", "subconscious_topics", nil, j.New("next", prepared.Get("next")))
	frame := objectValue(accepted.Get("next"))
	if frame.Get("stage") != "topic-notify" {
		t.Fatal(string(j.Encode(accepted)))
	}
	// A later edit must survive timer repair, cancellation and owner replacement.
	if err := os.WriteFile(path, []byte("Newer content"), 0600); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", effect)
	defer replacement.Close()
	wakes := thinkingWakeFixture(replacement)
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	waiting := replacement.InvokeTool(cancelled, "user-1", "subconscious_topics", nil, j.New("next", frame))
	if waiting.Get("next") == nil || waiting.Get("error") == nil && waiting.Get("receiptPending") != true {
		t.Fatal(string(j.Encode(waiting)))
	}
	failed = false
	repaired := replacement.InvokeTool(cancelled, "user-1", "subconscious_topics", nil, j.New("next", waiting.Get("next")))
	if repaired.Get("error") != nil || repaired.Get("result") == nil || calls < 2 || wakes() != 1 {
		t.Fatal(string(j.Encode(repaired)), calls)
	}
	bytes, err := os.ReadFile(path)
	if err != nil || string(bytes) != "Newer content" {
		t.Fatal("Timer repair resaved a topic", string(bytes), err)
	}
}

func TestNotificationLostPostReplyCannotReopenADeletedChannel(t *testing.T) {
	for _, previouslyDeleted := range []bool{false, true} {
		t.Run(fmt.Sprint(previouslyDeleted), func(t *testing.T) {
			root := t.TempDir()
			app, _ := filepath.Abs("../../..")
			directory := filepath.Join(root, "users", "user-1", "chats")
			effect := func(context.Context, string, string, any) (any, error) { return nil, nil }
			h := New(root, app, "user-1", effect)
			defer h.Close()
			call := func(fields *j.Object) any {
				reply := h.conversationToolCall(fields)
				if reply.Get("error") != nil {
					t.Fatal(string(j.Encode(reply)))
				}
				return reply.Get("result")
			}
			remove := func() {
				fields := j.New("action", "mutation", "directory", directory, "sessionId", "system_notifications")
				target := objectValue(call(fields.Copy().Merge(j.New("command", "history-target", "deleting", true))))
				call(fields.Copy().Merge(j.New("command", "delete", "now", float64(1700000002000))).Merge(objectValue(target.Get("value"))))
			}
			frame := func(id, text string) *j.Object {
				return j.New("op", "notify_user", "args", j.New("message", text), "context", j.New("invocationId", id), "directory", directory, "now", float64(1700000000000), "callId", id, "toolInvocation", j.New("user", "user-1", "name", "notify_user"))
			}
			if previouslyDeleted {
				seeded := h.beginNotificationTool(context.Background(), frame("seed", "Earlier channel"))
				seed := invokeUntilCompleted(t, h, context.Background(), "user-1", "notify_user", nil, j.New("next", seeded.Get("next")))
				if seed.Get("error") != nil {
					t.Fatal(string(j.Encode(seed)))
				}
				remove()
			}
			prepared := h.beginNotificationTool(context.Background(), frame("lost-post", "Accepted once"))
			q := objectValue(prepared.Get("next"))
			if q.Get("stage") != "notification-call" {
				t.Fatal(string(j.Encode(prepared)))
			}
			// Canonical publication succeeds; the tool's retained frame still precedes it.
			fields := objectValue(q.Get("notificationFields"))
			accepted := objectValue(call(fields))
			before, err := os.ReadFile(filepath.Join(directory, "system_notifications.md"))
			if err != nil {
				t.Fatal(err)
			}
			replay := objectValue(call(fields))
			after, err := os.ReadFile(filepath.Join(directory, "system_notifications.md"))
			if err != nil || string(before) != string(after) || replay.Get("messageId") != accepted.Get("messageId") {
				t.Fatal("Lost reply replay republished the notification", err)
			}
			remove()
			replacement := New(root, app, "user-1", effect)
			defer replacement.Close()
			replacement.conversations.Observe(h.conversations.Checkpoint())
			failed := replacement.InvokeTool(context.Background(), "user-1", "notify_user", nil, j.New("next", q))
			if failed.Get("error") != "Notifications conversation was deleted" || objectValue(failed.Get("next")).Get("completed") == nil {
				t.Fatal(string(j.Encode(failed)))
			}
			if _, err := os.Stat(filepath.Join(directory, "system_notifications.md")); !os.IsNotExist(err) {
				t.Fatal("Stale post recreated deleted channel", err)
			}
			// A separately prepared explicit notification can still open a new channel.
			fresh := replacement.beginNotificationTool(context.Background(), frame("new-post", "A new explicit notification"))
			finished := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "notify_user", nil, j.New("next", fresh.Get("next")))
			if finished.Get("error") != nil || finished.Get("result") == nil {
				t.Fatal(string(j.Encode(finished)))
			}
		})
	}
}

func TestFollowUpChecksCurrentPrivacyAfterLiveRunSnapshot(t *testing.T) {
	data, err := os.ReadFile("testdata/state-tool-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	var source *j.Object
	for _, entry := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(entry)
		if row.Get("label") == "follow-callback-default" {
			source = row
			break
		}
	}
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	directory := filepath.Join(root, "users", "user-1", "chats")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, stringValue(objectValue(source.Get("context")).Get("sessionId"))+".md")
	before := stringValue(source.Get("before"))
	if err := os.WriteFile(path, []byte(before), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", func(context.Context, string, string, any) (any, error) { return nil, nil })
	defer h.Close()
	h.liveRuns.Restore(objectValue(source.Get("run")).Copy().Merge(j.New("userId", "user-1", "sessionId", objectValue(source.Get("context")).Get("sessionId"))))
	frame := j.New("op", "chat_follow_up", "args", j.New(), "context", source.Get("context"), "directory", directory, "callId", "privacy-race", "toolInvocation", j.New("name", "chat_follow_up", "user", "user-1"))
	prepared := h.beginFollowUpTool(context.Background(), frame)
	if objectValue(prepared.Get("next")).Get("stage") != "follow-up-call" {
		t.Fatal("native run snapshot did not prepare a retained request", prepared)
	}
	// Lock the canonical source after the real native snapshot, before the
	// retained request is applied. No execution callback injects the race.
	locked := strings.Replace(before, `"meta":{}`, `"meta":{"privacy":{"private":true}}`, 1)
	if locked == before {
		t.Fatal("Fixture privacy header was not found")
	}
	if err := os.WriteFile(path, []byte(locked), 0600); err != nil {
		t.Fatal(err)
	}
	denied := invokeUntilCompleted(t, h, context.Background(), "user-1", "chat_follow_up", nil, j.New("next", prepared.Get("next")))
	if denied.Get("error") != "Follow-ups are available only in normal, unlocked foreground chats" {
		t.Fatal(string(j.Encode(denied)))
	}
	bytes, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(bytes), `"followUp"`) {
		t.Fatal("Follow-up crossed a newly locked source", err)
	}
}
