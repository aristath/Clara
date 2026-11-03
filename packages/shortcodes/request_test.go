package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestParserAcknowledgmentAndRestart(t *testing.T) {
	recipe, err := ValidateRecipe("note", j.New("description", "status", "has_content", true, "show_content", false, "tool_call", "presence_write", "tool_call_args", j.New("text", "$content")))
	if err != nil {
		t.Fatal(err)
	}
	snapshots := []any{j.New("recipe", recipe, "revision", "fixture")}
	id := t.Name()
	defer closeParser(id)
	first := j.New("kind", "push", "text", "before <note>do it</note>")
	q := j.New("parser", id, "sequence", float64(0), "recipes", snapshots, "step", first)
	reply, err := parserStep(q)
	if err != nil {
		t.Fatal(err)
	}
	again, err := parserStep(q)
	if err != nil || !j.DeepEqual(reply, again) {
		t.Fatalf("lost acknowledgment: %s %v", j.Encode(again), err)
	}
	second := j.New("kind", "push", "text", " after <note>new</note>")
	q = j.New("parser", id, "sequence", float64(1), "step", second)
	expected, err := parserStep(q)
	if err != nil {
		t.Fatal(err)
	}
	closeParser(id) // Equivalent to process restart: native state is gone.
	missing, err := parserStep(q)
	if err != nil || missing.Get("missing") != true {
		t.Fatalf("missing state: %s %v", j.Encode(missing), err)
	}
	q.Set("recipes", snapshots)
	q.Set("history", []any{first})
	restored, err := parserStep(q)
	if err != nil || !j.DeepEqual(expected, restored) {
		t.Fatalf("replay: %s expected %s %v", j.Encode(restored), j.Encode(expected), err)
	}
	events := array(restored.Get("events"))
	calls := 0
	for _, event := range events {
		if object(event).Get("type") == "invoke" {
			calls++
			if object(object(event).Get("value")).Get("content") != "new" {
				t.Fatal("acknowledged action re-emitted")
			}
		}
	}
	if calls != 1 {
		t.Fatalf("calls: %d", calls)
	}
	finish, err := parserStep(j.New("parser", id, "sequence", float64(2), "step", j.New("kind", "finish", "normal", true)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = parserStep(j.New("parser", id, "sequence", float64(3), "step", first)); err == nil {
		t.Fatalf("push after finish accepted: %s", j.Encode(finish))
	}
	closeParser(id)
	parsers.Lock()
	_, exists := parsers.items[id]
	parsers.Unlock()
	if exists {
		t.Fatal("closed parser retained")
	}
}
