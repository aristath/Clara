package conversations

import (
	"os"
	"path/filepath"
	"testing"
)

func reviewTestChat(t *testing.T, root, id string, count int) {
	t.Helper()
	chat := testChat()
	obj(chat.Get("metadata")).Set("id", id)
	messages := []any{}
	for n := 1; n <= count; n++ {
		message := obj(clone(arr(chat.Get("messages"))[0]))
		message.Set("id", n)
		message.Set("session_id", id)
		message.Set("reaction", "heart")
		message.Set("reaction_created_at", n*1000)
		messages = append(messages, message)
	}
	chat.Set("messages", messages)
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
}
func reviewTestQuery(root, operation string) *Object {
	return New("directory", root, "command", "reaction-review", "operation", operation, "userId", "user-1", "now", 1700000000000)
}
func reviewTestValue(c *autonomyClient, q *Object) *Object {
	return obj(obj(c.ok("mutation", q)).Get("value"))
}

func TestReactionReviewThresholdLimitAndStaleObservations(t *testing.T) {
	root := t.TempDir()
	reviewTestChat(t, root, "chat", 99)
	c := autonomyClient{t: t}
	if len(arr(reviewTestValue(&c, reviewTestQuery(root, "prepare")).Get("reactions"))) != 0 {
		t.Fatal("Threshold lost")
	}
	if err := os.Remove(filepath.Join(root, "chat.md")); err != nil {
		t.Fatal(err)
	}
	reviewTestChat(t, root, "chat", 205)
	prepared := reviewTestValue(&c, reviewTestQuery(root, "prepare"))
	rows := arr(prepared.Get("reactions"))
	if len(rows) != 200 || obj(rows[0]).Get("message_id") != float64(205) || obj(rows[199]).Get("message_id") != float64(6) {
		t.Fatal("Selection/order changed")
	}
	row, _ := Read(root, "chat")
	chat := obj(clone(row.Get("chat")))
	messageByID(chat, float64(205)).Set("reaction_created_at", 999000)
	messageByID(chat, float64(204)).Set("content", New("version", 1, "parts", []any{New("type", "text", "text", "Newer content")}))
	messageByID(chat, float64(203)).Set("reaction", "thumbs_up")
	messages := []any{}
	for _, v := range arr(chat.Get("messages")) {
		if obj(v).Get("id") != float64(202) {
			messages = append(messages, v)
		}
	}
	chat.Set("messages", messages)
	obj(chat.Get("metadata")).Set("archived_at", 2000)
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	q := reviewTestQuery(root, "ack").Merge(New("observed", prepared.Get("observed")))
	if got := reviewTestValue(&c, q).Get("updated"); got != float64(196) {
		t.Fatalf("Acknowledged stale reaction: %v", got)
	}
	saved, _ := Read(root, "chat")
	path, _ := Path(root, "chat")
	before, _ := os.ReadFile(path)
	for _, id := range []float64{1, 5, 203, 204, 205} {
		if truth(messageByID(obj(saved.Get("chat")), id).Get("reaction_processed")) {
			t.Fatalf("Newer/unreviewed %v consumed", id)
		}
	}
	if reviewTestValue(&c, q).Get("updated") != float64(0) {
		t.Fatal("Duplicate ack changed result")
	}
	fresh := autonomyClient{t: t, guard: c.guard}
	q.Set("recovering", true)
	if reviewTestValue(&fresh, q).Get("updated") != float64(196) {
		t.Fatal("Lost reply recovery lost result")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("Replay repeated publication")
	}
}

func TestReactionReviewPartialAcknowledgementRecoversAndIsolatesDamage(t *testing.T) {
	root := t.TempDir()
	reviewTestChat(t, root, "a-damaged", 1)
	reviewTestChat(t, root, "z-healthy", 1)
	c := autonomyClient{t: t}
	prepared := reviewTestValue(&c, reviewTestQuery(root, "prepare").Merge(New("threshold", 0)))
	path := filepath.Join(root, "a-damaged.md")
	original, _ := os.ReadFile(path)
	if err := os.WriteFile(path, []byte("Damaged source must survive"), 0600); err != nil {
		t.Fatal(err)
	}
	q := reviewTestQuery(root, "ack").Merge(New("observed", prepared.Get("observed")))
	if !c.call("mutation", q).Has("error") {
		t.Fatal("Damage became authoritative empty result")
	}
	healthy, _ := os.ReadFile(filepath.Join(root, "z-healthy.md"))
	row, _ := Read(root, "z-healthy")
	if !truth(messageByID(obj(row.Get("chat")), float64(1)).Get("reaction_processed")) {
		t.Fatal("Healthy peer blocked")
	}
	damaged, _ := os.ReadFile(path)
	if string(damaged) != "Damaged source must survive" {
		t.Fatal("Damage overwritten")
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	q.Set("recovering", true)
	fresh := autonomyClient{t: t, guard: c.guard}
	if reviewTestValue(&fresh, q).Get("updated") != float64(2) {
		t.Fatal("Partial ack did not recover")
	}
	after, _ := os.ReadFile(filepath.Join(root, "z-healthy.md"))
	if string(healthy) != string(after) {
		t.Fatal("Accepted write repeated")
	}
}

func TestReactionReviewUnavailableInventoryAndReplacedDirectory(t *testing.T) {
	root := t.TempDir()
	reviewTestChat(t, root, "chat", 100)
	c := autonomyClient{t: t}
	prepared := reviewTestValue(&c, reviewTestQuery(root, "prepare"))
	if err := os.WriteFile(filepath.Join(root, "broken.md"), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if len(arr(reviewTestValue(&c, reviewTestQuery(root, "prepare")).Get("reactions"))) != 100 {
		t.Fatal("Healthy review blocked")
	}
	if !c.call("mutation", reviewTestQuery(root, "prepare").Merge(New("threshold", 101))).Has("error") {
		t.Fatal("Unreadable source became below-threshold")
	}
	if err := os.Rename(root, root+"-retained"); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root + "-retained")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if !c.call("mutation", reviewTestQuery(root, "ack").Merge(New("observed", prepared.Get("observed")))).Has("error") {
		t.Fatal("Review rebound to replacement directory")
	}
	entries, _ := os.ReadDir(root)
	if len(entries) != 0 {
		t.Fatal("Replacement was written")
	}
}

func TestReactionReviewDistinguishesDeletedAndUnavailableConversation(t *testing.T) {
	for _, deleted := range []bool{false, true} {
		root := t.TempDir()
		reviewTestChat(t, root, "chat", 1)
		c := autonomyClient{t: t}
		prepared := reviewTestValue(&c, reviewTestQuery(root, "prepare").Merge(New("threshold", 0)))
		path := filepath.Join(root, "chat.md")
		if deleted {
			c.ok("mutation", mutationFrame(t, root, "delete"))
		} else if err := os.Rename(path, path+".offline"); err != nil {
			t.Fatal(err)
		}
		q := reviewTestQuery(root, "ack").Merge(New("observed", prepared.Get("observed")))
		if deleted {
			before, _ := os.ReadFile(path)
			if reviewTestValue(&c, q).Get("updated") != float64(0) {
				t.Fatal("Deleted conversation consumed reactions")
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("Deleted conversation recreated")
			}
		} else {
			if !c.call("mutation", q).Has("error") {
				t.Fatal("Missing conversation became authoritative empty")
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatal("Missing source was invented")
			}
			if err := os.Rename(path+".offline", path); err != nil {
				t.Fatal(err)
			}
			if reviewTestValue(&c, q).Get("updated") != float64(1) {
				t.Fatal("Restored source did not recover")
			}
		}
	}
}

func TestReactionReviewNormalizesNumericSelectionBoundaries(t *testing.T) {
	root := t.TempDir()
	reviewTestChat(t, root, "chat", 4)
	c := autonomyClient{t: t}
	for _, threshold := range []any{float64(3), "3", "3.9"} {
		value := reviewTestValue(&c, reviewTestQuery(root, "prepare").Merge(New("threshold", threshold, "limit", "2")))
		if len(arr(value.Get("reactions"))) != 2 {
			t.Fatal("Equivalent selection boundary was not normalized")
		}
	}
	if len(arr(reviewTestValue(&c, reviewTestQuery(root, "prepare").Merge(New("threshold", "unavailable"))).Get("reactions"))) != 0 {
		t.Fatal("Unknown threshold invented zero")
	}
}
