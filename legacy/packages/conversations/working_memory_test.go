package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestPreparedNotesPreserveNewerNotesAndAllowUnrelatedTranscriptChanges(t *testing.T) {
	for _, changeNote := range []bool{false, true} {
		root, _ := readStateFixture(t)
		owner := &Owner{}
		q := New("op", "autonomy", "action", "working-memory", "command", "prepare-write", "directory", root, "sessionId", "chat", "content", "Intended note")
		reply := obj(owner.Call(q, nil).Get("value"))
		if reply.Get("error") != nil {
			t.Fatal(string(Encode(reply)))
		}
		prepared := obj(reply.Get("value"))
		row := obj(owner.Call(New("op", "read", "directory", root, "id", "chat"), nil).Get("value"))
		chat := obj(clone(row.Get("chat")))
		if changeNote {
			chat.Set("note", "A newer note")
		} else {
			obj(chat.Get("metadata")).Set("name", "A newer title")
		}
		changed := owner.Call(New("op", "write", "directory", root, "chat", chat), nil)
		if changed.Get("error") != nil {
			t.Fatal(string(Encode(changed)))
		}
		result := obj(owner.Call(prepared.Copy().Merge(New("op", "autonomy", "action", "working-memory", "recovering", true)), nil).Get("value"))
		if changeNote && result.Get("conflict") != true {
			t.Fatal("newer note was overwritten", string(Encode(result)))
		}
		if !changeNote && result.Get("error") != nil {
			t.Fatal("unrelated edit blocked note", string(Encode(result)))
		}
		current := obj(obj(owner.Call(New("op", "read", "directory", root, "id", "chat"), nil).Get("value")).Get("chat"))
		want := "Intended note"
		if changeNote {
			want = "A newer note"
		}
		if current.Get("note") != want || !changeNote && obj(current.Get("metadata")).Get("name") != "A newer title" {
			t.Fatal(string(Encode(current)))
		}
	}
}

func TestPreparedNoteRecoveryConfirmsCanonicalUTF8WithoutAnotherRevision(t *testing.T) {
	root, _ := readStateFixture(t)
	owner := &Owner{}
	q := New("op", "autonomy", "action", "working-memory", "command", "prepare-write", "directory", root, "sessionId", "chat", "content", j.FromUnits([]uint16{'a', 0xd800, 'b'}))
	prepared := obj(obj(owner.Call(q, nil).Get("value")).Get("value"))
	write := prepared.Copy().Merge(New("op", "autonomy", "action", "working-memory"))
	if reply := obj(owner.Call(write, nil).Get("value")); reply.Get("error") != nil {
		t.Fatal(string(Encode(reply)))
	}
	before := obj(obj(owner.Call(New("op", "read", "directory", root, "id", "chat"), nil).Get("value")).Get("chat"))
	checkpoint := owner.Checkpoint()
	owner = &Owner{}
	write.Set("recovering", true)
	if reply := obj(owner.Call(write, checkpoint).Get("value")); reply.Get("error") != nil {
		t.Fatal(string(Encode(reply)))
	}
	after := obj(obj(owner.Call(New("op", "read", "directory", root, "id", "chat"), nil).Get("value")).Get("chat"))
	if after.Get("note") != "a\uFFFDb" || !j.DeepEqual(before, after) {
		t.Fatal("recovery rewrote the accepted note", string(Encode(after)))
	}
}
