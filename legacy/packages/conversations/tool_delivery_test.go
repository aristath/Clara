package conversations

import (
	"os"
	"path/filepath"
	"testing"
)

func deliveryFixture(t *testing.T) (string, *Object) {
	t.Helper()
	root := jobTestRoot(t)
	input := jobTestInput()
	obj(input.Get("owner")).Set("messageId", 1)
	job := obj(jobTestValue(t, root, "create", input))
	jobTestValue(t, root, "finish", job.Get("id"), "succeeded", New("ok", true, "text", "Accepted once"))
	return root, toolResultFrame(root, "delivery-target").Merge(New("id", job.Get("id")))
}

func TestToolDeliveryMergesLatestContentAndDeduplicates(t *testing.T) {
	root, q := deliveryFixture(t)
	target := obj(jobTestValue(t, root, "toolContext", q))
	if target.Get("published") != false || target.Get("removed") != nil {
		t.Fatalf("Unexpected target %s", Encode(target))
	}
	directory := filepath.Join(filepath.Dir(root), "chats")
	row, err := Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	message := messageByID(chat, float64(1))
	parts := arr(obj(message.Get("content")).Get("parts"))
	parts = append(parts, New("type", "text", "text", "Newer edit survives"), New("type", "image", "assetId", "saved", "filename", "image.png"))
	message.Set("content", queueContent(New("parts", parts)))
	if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	publication := q.Copy().Merge(New("command", "delivery-publish", "parts", []any{New("type", "tool_result", "id", "call", "name", "write_file", "result", "Accepted once"), New("type", "image", "assetId", "saved", "filename", "image.png")}))
	first := obj(jobTestValue(t, root, "toolContext", publication))
	if first.Get("updated") != true {
		t.Fatal("Result was not published")
	}
	retried := obj(jobTestValue(t, root, "toolContext", publication.Copy().Merge(New("recovering", true))))
	if retried.Get("updated") != false || retried.Get("published") != true {
		t.Fatal("Retry republished an accepted result")
	}
	row, err = Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	parts = arr(queueContent(messageByID(obj(row.Get("chat")), float64(1)).Get("content")).Get("parts"))
	images, results, newer := 0, 0, false
	for _, value := range parts {
		part := obj(value)
		if part.Get("type") == "image" {
			images++
		}
		if part.Get("type") == "tool_result" {
			results++
		}
		newer = newer || part.Get("text") == "Newer edit survives"
	}
	if images != 1 || results != 1 || !newer {
		t.Fatalf("Delivery lost new content or duplicated output: %s", Encode(parts))
	}
}

func TestToolDeliveryDoesNotRestoreAnEditedAwayCall(t *testing.T) {
	root, q := deliveryFixture(t)
	publication := q.Copy().Merge(New("command", "delivery-publish", "hasCall", true, "parts", []any{New("type", "tool_result", "id", "call", "name", "write_file", "result", "Accepted once")}))
	value := obj(jobTestValue(t, root, "toolContext", publication))
	if value.Get("removed") != true || value.Get("updated") != false {
		t.Fatal("Late result restored a removed tool call")
	}
	foreign, err := jobTestRequest(root, "toolContext", q.Copy().Merge(New("userId", "other")))
	if err != nil || obj(foreign).Get("error") == nil {
		t.Fatal("Delivery crossed its original user")
	}
	target := obj(jobTestValue(t, root, "toolContext", q))
	origin := obj(obj(target.Get("job")).Get("owner")).Copy().Merge(New("runId", "different-run"))
	changed, err := jobTestRequest(root, "toolContext", publication.Copy().Merge(New("owner", origin)))
	if err != nil || obj(changed).Get("storage") != true {
		t.Fatal("Prepared delivery lost its original source guard")
	}
}

func TestToolAttachmentMatchingPreservesOptionalFields(t *testing.T) {
	part := New("type", "image", "assetId", "saved", "filename", "image.png")
	if !ToolAttachmentMatches(part, New("assetId", "saved")) || ToolAttachmentMatches(part, New("assetId", "saved", "alt", nil)) || ToolAttachmentMatches(part, New("assetId", "saved", "filename", "different.png")) {
		t.Fatal("Attachment reference wildcards changed")
	}
	part.Set("alt", nil)
	if !ToolAttachmentMatches(part, New("assetId", "saved", "alt", nil)) || ToolAttachmentMatches(New("type", "text", "assetId", "saved"), New("assetId", "saved")) {
		t.Fatal("Attachment type or explicit optional fields were ignored")
	}
}

func TestToolDeliveryDoesNotAcceptMissingPreparedOutput(t *testing.T) {
	root, q := deliveryFixture(t)
	path := filepath.Join(filepath.Dir(root), "chats", "chat.md")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	reply, err := jobTestRequest(root, "toolContext", q.Copy().Merge(New("command", "delivery-publish")))
	if err != nil || obj(reply).Get("storage") != true {
		t.Fatalf("Missing prepared output became successful delivery: %s %v", Encode(reply), err)
	}
	after, err := os.ReadFile(path)
	if err != nil || string(before) != string(after) {
		t.Fatal("Missing output changed the canonical conversation")
	}
}

func TestToolDeliveryResumesFromExactGlobalHistoryOnce(t *testing.T) {
	root, q := deliveryFixture(t)
	jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "delivery-publish", "parts", []any{New("type", "tool_result", "id", "call", "name", "write_file", "result", "Accepted once")})))
	resume := q.Copy().Merge(New("command", "delivery-resume"))
	if obj(jobTestValue(t, root, "toolContext", resume)).Get("needsHistory") != true {
		t.Fatal("Unobserved global history became an absent origin")
	}
	jobTestValue(t, root, "toolContext", resume.Copy().Merge(New("history", nil)))
	if len(arr(jobTestValue(t, root, "failures", "chat"))) != 0 {
		t.Fatal("Absent history fabricated a continuation")
	}
	// A same-user worker/global origin need not be stored in this parent chat.
	resume.Set("history", New("id", "run", "refId", "worker-chat", "status", "interrupted"))
	jobTestValue(t, root, "toolContext", resume)
	jobTestValue(t, root, "toolContext", resume)
	if len(arr(jobTestValue(t, root, "failures", "chat"))) != 1 {
		t.Fatal("Orphaned accepted output was lost or resumed twice")
	}
}

func TestToolDeliveryAlreadyQueuedResumeNeedsNoHistoryRead(t *testing.T) {
	root, q := deliveryFixture(t)
	directory := filepath.Join(filepath.Dir(root), "chats")
	row, err := Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	chat.Ensure("state").Set("queue", New("1", New("id", 1, "request_id", "resumed", "status", "done", "created_at", 1000, "run_id", "resumed-run", "options", New("resumeJobIds", []any{q.Get("id")}))))
	if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	result := obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "delivery-resume"))))
	if result.Get("needsHistory") == true || len(arr(jobTestValue(t, root, "failures", "chat"))) != 0 {
		t.Fatal("Already accepted queue resume acquired a history dependency")
	}
}
