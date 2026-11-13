package domains

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNotificationToolPublishesOneTrimmedCanonicalMessage(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	first := invokeUntilCompleted(t, h, t.Context(), "user-1", "notify_user", j.New("message", "  Bring an umbrella.  "), j.New("callId", "notification-original"))
	result := objectValue(first.Get("result"))
	if first.Has("error") || result.Get("ok") != true || !strings.Contains(stringValue(result.Get("text")), "Notifications") {
		t.Fatal(string(j.Encode(first)))
	}
	directory := filepath.Join(h.root, "users/user-1/chats")
	document, err := conversations.Read(directory, "system_notifications")
	if err != nil {
		t.Fatal(err)
	}
	chat := objectValue(document.Get("chat"))
	messages := values(chat.Get("messages"))
	if len(messages) != 1 || objectValue(messages[0]).Get("id") != objectValue(result.Get("data")).Get("messageId") || conversations.DisplayText(conversations.NormalizeContent(objectValue(messages[0]).Get("content"))) != "Bring an umbrella." {
		t.Fatal("notification lost original content/identity", string(j.Encode(document)))
	}
	path, err := conversations.Path(directory, "system_notifications")
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	replay := h.InvokeTool(t.Context(), "user-1", "notify_user", j.New("message", "Do not publish again"), j.New("next", first.Get("next")))
	after, err := os.ReadFile(path)
	if err != nil || !j.DeepEqual(replay.Get("result"), first.Get("result")) || string(after) != string(before) {
		t.Fatal("accepted notification was republished", string(j.Encode(replay)), err)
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
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	directory := filepath.Join(root, "users", "user-1", "chats")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", func(context.Context, string, string, any) (any, error) { return nil, nil })
	defer h.Close()
	fields := j.New("directory", directory, "sessionId", "chat", "userId", "user-1", "name", "Chat", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	message, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "assistant", "content", "Accepted response", "requestId", "privacy-race-source")))
	if err != nil {
		t.Fatal(err)
	}
	messageID := objectValue(objectValue(message).Get("value")).Get("id")
	path := filepath.Join(directory, "chat.md")
	bytesBefore, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	before := string(bytesBefore)
	h.liveRuns.Restore(j.New("id", "privacy-race-run", "status", "running", "aborted", false, "assistantMessageId", messageID, "createdAt", float64(1000), "userId", "user-1", "sessionId", "chat"))
	frame := j.New("op", "chat_follow_up", "args", j.New(), "context", j.New("sessionId", "chat", "messageId", messageID, "invocationId", "privacy-race"), "directory", directory, "callId", "privacy-race", "toolInvocation", j.New("name", "chat_follow_up", "user", "user-1"))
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
