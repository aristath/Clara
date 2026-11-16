package domains

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func finishDomain(h *Handler, input *j.Object) *j.Object {
	for i := 0; i < 100; i++ {
		reply := h.privateCall(input)
		next, ok := reply.Get("next").(*j.Object)
		if !ok || reply.Get("error") != nil {
			return reply
		}
		input = next
	}
	return j.New("error", "operation did not settle")
}

func TestScratchpadLostReplyConfirmsItsAppendAfterNewerWorkAndOwnerReplacement(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	prepared := h.privateCall(j.New("domain", "scratchpad", "invocationId", "first", "op", "write", "path", "notes", "content", "αβ\n", "mode", "append"))
	next, ok := prepared.Get("next").(*j.Object)
	if !ok || prepared.Get("error") != nil {
		t.Fatalf("missing continuation: %s", j.Encode(prepared))
	}
	path := filepath.Join(root, "scratchpad/user-1/notes")
	if data, err := os.ReadFile(path); err != nil || len(data) != 0 {
		t.Fatalf("preparation wrote content: %s %v", data, err)
	}
	published := h.privateCall(next)
	if published.Get("error") != nil {
		t.Fatal(published.Get("error"))
	}
	newer := finishDomain(h, j.New("domain", "scratchpad", "invocationId", "second", "op", "write", "path", "notes", "content", "newer\n", "mode", "append"))
	if newer.Get("error") != nil {
		t.Fatal(newer.Get("error"))
	}
	before, _ := os.Stat(path)
	h = New(root, root, "user-1", nil)
	next.Set("recovering", true)
	recovered := h.privateCall(next)
	if recovered.Get("error") != nil || string(j.Encode(recovered.Get("result"))) != string(j.Encode(published.Get("result"))) {
		t.Fatalf("lost append result: %s", j.Encode(recovered))
	}
	data, err := os.ReadFile(path)
	after, _ := os.Stat(path)
	if err != nil || string(data) != "αβ\nnewer\n" || before.ModTime() != after.ModTime() {
		t.Fatalf("append repeated or newer data changed: %q %v", data, err)
	}
}

func TestScratchpadConcurrentIdenticalAppendsHaveDistinctReceipts(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	const count = 40
	var wg sync.WaitGroup
	for i := range count {
		wg.Add(1)
		go func() {
			defer wg.Done()
			input := j.New("domain", "scratchpad", "invocationId", fmt.Sprint(i), "op", "write", "path", "notes", "content", "αβ\n", "mode", "append")
			prepared := h.privateCall(input)
			next, ok := prepared.Get("next").(*j.Object)
			if !ok {
				t.Errorf("preparation: %s", j.Encode(prepared))
				return
			}
			// A retry can reach the owner without knowing whether its first
			// publication was dispatched. Identical other appends cannot be
			// mistaken for this one because its offset was reserved in order.
			next.Set("recovering", true)
			if reply := finishDomain(h, next); reply.Get("error") != nil {
				t.Errorf("append failed: %s", j.Encode(reply))
			}
		}()
	}
	wg.Wait()
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/notes"))
	if err != nil || string(data) != strings.Repeat("αβ\n", count) {
		t.Fatalf("appends lost or repeated: %q %v", data, err)
	}
}

func TestScratchpadLostPreparationReplyKeepsItsQueueReservation(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	input := j.New("domain", "scratchpad", "invocationId", "first", "op", "write", "path", "notes", "content", "same\n", "mode", "append")
	prepared := h.privateCall(input)
	retried := h.privateCall(input)
	if string(j.Encode(prepared.Get("next"))) != string(j.Encode(retried.Get("next"))) {
		t.Fatal("lost preparation changed the reservation")
	}
	second := make(chan *j.Object, 1)
	go func() {
		second <- h.privateCall(j.New("domain", "scratchpad", "invocationId", "second", "op", "write", "path", "notes", "content", "same\n", "mode", "append"))
	}()
	select {
	case reply := <-second:
		t.Fatalf("second append prepared before the first settled: %s", j.Encode(reply))
	case <-time.After(20 * time.Millisecond):
	}
	if reply := finishDomain(h, retried.Get("next").(*j.Object)); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	var next *j.Object
	select {
	case reply := <-second:
		next = reply.Get("next").(*j.Object)
	case <-time.After(time.Second):
		t.Fatal("settled append did not release its queue")
	}
	if reply := finishDomain(h, next); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/notes"))
	if err != nil || string(data) != "same\nsame\n" {
		t.Fatalf("one identical append was lost: %q %v", data, err)
	}
}

func TestReplacementRestoresPendingAppendBeforeAdmittingAnotherIdenticalWrite(t *testing.T) {
	root := t.TempDir()
	old := New(root, root, "user-1", nil)
	prepared := old.privateCall(j.New("domain", "scratchpad", "invocationId", "first", "op", "write", "path", "notes", "content", "same\n", "mode", "append"))
	next := prepared.Get("next").(*j.Object)
	h := New(root, root, "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action != "domainObservations" {
			t.Fatal("unexpected callback", action)
		}
		return j.New("source", prepared.Get("source"), "active", []any{next}), nil
	})
	if err := h.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	second := make(chan *j.Object, 1)
	go func() {
		second <- h.privateCall(j.New("domain", "scratchpad", "invocationId", "second", "op", "write", "path", "notes", "content", "same\n", "mode", "append"))
	}()
	select {
	case reply := <-second:
		t.Fatalf("replacement lost pending queue reservation: %s", j.Encode(reply))
	case <-time.After(20 * time.Millisecond):
	}
	next.Set("recovering", true)
	if reply := finishDomain(h, next); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	select {
	case reply := <-second:
		if reply := finishDomain(h, reply.Get("next").(*j.Object)); reply.Get("error") != nil {
			t.Fatal(reply.Get("error"))
		}
	case <-time.After(time.Second):
		t.Fatal("restored append did not release queued work")
	}
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/notes"))
	if err != nil || string(data) != "same\nsame\n" {
		t.Fatalf("restart lost or repeated an append: %q %v", data, err)
	}
}

func TestPresenceLostReplyUsesSameReceiptAcrossOwnerReplacement(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	prepared := h.privateCall(j.New("domain", "presence", "op", "write", "text", "Feeling rested", "invocationId", "one", "at", float64(1000)))
	next, ok := prepared.Get("next").(*j.Object)
	if !ok || prepared.Get("error") != nil {
		t.Fatalf("missing continuation: %s", j.Encode(prepared))
	}
	published := h.privateCall(next)
	if published.Get("error") != nil {
		t.Fatalf("publication: %s", j.Encode(published))
	}
	h = New(root, root, "user-1", nil)
	next.Set("recovering", true)
	recovered := h.privateCall(next)
	if recovered.Get("error") != nil || string(j.Encode(recovered.Get("result"))) != string(j.Encode(published.Get("result"))) {
		t.Fatalf("presence reply changed: %s", j.Encode(recovered))
	}
	listed := h.privateCall(j.New("domain", "presence", "op", "list"))
	if entries := listed.Get("result").(*j.Object).Get("entries").([]any); len(entries) != 1 {
		t.Fatal("presence was duplicated", string(j.Encode(listed)))
	}
}

func TestScratchpadRequeuesChangedInodeBeforePublishingThroughAnAlias(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	input := j.New("domain", "scratchpad", "invocationId", "first", "op", "write", "path", "notes", "content", "same\n", "mode", "append")
	prepared := h.privateCall(input)
	first := prepared.Get("next").(*j.Object)
	dir := filepath.Join(root, "scratchpad/user-1")
	if err := os.WriteFile(filepath.Join(dir, "replacement"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "replacement"), filepath.Join(dir, "notes")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("notes", filepath.Join(dir, "alias")); err != nil {
		t.Fatal(err)
	}
	other := input.Copy()
	other.Set("invocationId", "second")
	other.Set("path", "alias")
	second := h.privateCall(other).Get("next").(*j.Object)
	resumed := make(chan *j.Object, 1)
	go func() { resumed <- h.privateCall(first) }()
	select {
	case reply := <-resumed:
		t.Fatalf("changed inode bypassed the alias reservation: %s", j.Encode(reply))
	case <-time.After(20 * time.Millisecond):
	}
	if reply := finishDomain(h, second); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	select {
	case reply := <-resumed:
		if reply.Get("error") != nil {
			t.Fatal(reply.Get("error"))
		}
		// This fresh plan was captured after the second append, even if its
		// first publication attempt is then lost before dispatch.
		next := reply.Get("next").(*j.Object)
		next.Set("recovering", true)
		if reply := finishDomain(h, next); reply.Get("error") != nil {
			t.Fatal(reply.Get("error"))
		}
	case <-time.After(time.Second):
		t.Fatal("changed target never resumed")
	}
	data, err := os.ReadFile(filepath.Join(dir, "notes"))
	if err != nil || string(data) != "same\nsame\n" {
		t.Fatalf("alias append was lost: %q %v", data, err)
	}
}
