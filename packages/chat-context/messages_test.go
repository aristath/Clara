package chatcontext

import (
	"sync"
	"testing"
)

func TestProjectionRetriesKeepSlotsAndSourceImmutable(t *testing.T) {
	q := New("role", "assistant", "supportsTools", true, "reference", New("sessionId", "owner", "messageId", float64(1)), "parts", []any{
		New("type", "text", "text", "before "),
		New("type", "tool_call", "id", "accepted", "name", "save", "args", New("text", "saved")),
		New("type", "tool_result", "id", "accepted", "name", "save", "result", "completed"),
		New("type", "image", "assetId", "picture", "mimeType", "image/png", "filename", "picture.png"),
	})
	before := js(q)
	expected := js(ProjectMessages(q))
	var workers sync.WaitGroup
	for range 16 {
		workers.Go(func() {
			if got := js(ProjectMessages(q)); got != expected {
				t.Error("retry changed projection")
			}
		})
	}
	workers.Wait()
	if js(q) != before {
		t.Fatal("projection mutated source")
	}
	result := ProjectMessages(q)
	slots := array(result.Get("media"))
	if len(slots) != 1 {
		t.Fatalf("wrong media slots: %s", js(slots))
	}
	slot := object(slots[0])
	messages := array(result.Get("messages"))
	// The inserted source observation moves the generated media message to index three.
	if number(slot.Get("message")) != 3 || number(slot.Get("part")) != 1 || slot.Get("assetId") != "picture" {
		t.Fatalf("slot lost source association: %s", js(slot))
	}
	if object(messages[1]).Get("role") != "assistant" || object(messages[2]).Get("role") != "tool" {
		t.Fatal("receipt separated from accepted call")
	}
}

func TestPlanningAndRuntimeConversionDoNotLeakMediaSlots(t *testing.T) {
	q := New("role", "user", "parts", []any{New("type", "image", "assetId", "private", "filename", "image", "mimeType", "image/gif")}, "notes", New("imagePlaceholder", "[Image]"))
	planned := ProjectMessages(q.Copy().Merge(New("planning", true)))
	if len(array(planned.Get("media"))) != 0 {
		t.Fatal("planning requested media resolution")
	}
	runtime := ProjectMessages(q.Copy().Merge(New("runtimeInput", true, "available", New("0", true))))
	if len(array(runtime.Get("media"))) != 0 {
		t.Fatal("runtime text conversion retained obsolete media slots")
	}
	textOnly := ProjectMessages(New("role", "user", "parts", []any{New("type", "text", "text", "clara-tool-media:private")}))
	if len(array(textOnly.Get("media"))) != 0 {
		t.Fatal("participant text became an authorized asset slot")
	}
}
