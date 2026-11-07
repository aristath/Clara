package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeExecutionKeepsDistinctEffectsWithinOneInvocation(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	directory := filepath.Join(root, "users/user-1/presence")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	first, second := "Fri, 06 Nov 2026 12:00:00 GMT", "Sat, 07 Nov 2026 12:00:00 GMT"
	write := func(id, at, text string) error {
		return os.WriteFile(filepath.Join(directory, id+".md"), []byte("---\n"+string(j.Encode(j.New("id", id, "created_at", at)))+"\n---\n"+text), 0600)
	}
	if err := write(strings.Repeat("a", 64), first, "First original entry"); err != nil {
		t.Fatal(err)
	}
	receipts := map[string]*j.Object{}
	starts := 0
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "jobProvider" {
			return j.New("active", []any{}), nil
		}
		q := objectValue(args)
		id := stringValue(q.Get("id"))
		if q.Get("command") == "start" {
			starts++
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			codec := objectValue(effect.Get("known")).Copy()
			for _, value := range values(effect.Get("dates")) {
				at, order := float64(1793966400000), float64(0)
				if value == second {
					at, order = 1794052800000, 1
				}
				codec.Set(stringValue(value), j.New("at", at, "order", order))
			}
			receipts[id] = j.New("host", "codec-sequence-test", "status", "done", "receipt", id, "value", codec)
			if starts == 1 {
				// A new entry arrives after the first timestamp request was frozen.
				if err := write(strings.Repeat("b", 64), second, "Second original entry"); err != nil {
					return nil, err
				}
			}
		}
		if receipt := receipts[id]; receipt != nil {
			return receipt, nil
		}
		return j.New("host", "codec-sequence-test", "status", "missing", "calls", []any{}), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "codec-sequence-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	job, err := profile.Enqueue(j.New("name", "presence_read", "callId", "original", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "original", "profile", "playbooks", "workspace", root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	completed := make(chan *j.Object, 1)
	go func() {
		result, err := x.invokeTool(context.Background(), job)
		completed <- fileReply(result, err)
	}()
	select {
	case reply := <-completed:
		if reply.Get("error") != nil || starts != 2 || len(receipts) != 2 || len(values(objectValue(objectValue(reply.Get("result")).Get("data")).Get("entries"))) != 2 {
			t.Fatal("Distinct native effects reused an earlier physical outcome", string(j.Encode(reply)), starts, len(receipts))
		}
	case <-time.After(2 * time.Second):
		h.Close()
		<-completed
		t.Fatal("A later timestamp request kept replaying the first physical outcome", starts, len(receipts))
	}
}
