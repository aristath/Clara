package domains

import (
	"context"
	"errors"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCancelledCanonicalRunRetiresOnlyConfirmedActionTrees(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
	provider.effect = func(context.Context, string, string, any) (any, error) {
		return nil, errors.New("controlled lost provider reply")
	}
	x, err := h.chatExecutionOwner(t.Context(), "user-1", j.New())
	if err != nil {
		t.Fatal(err)
	}
	frames := map[string]*j.Object{}
	for _, name := range []string{"confirmed", "parent", "uncertain"} {
		input := physicalTestInput("playbook-process")
		objectValue(input.Get("job")).Set("direct", true)
		objectValue(input.Get("effect")).Set("request", j.New("file", "/bin/true", "args", []any{}))
		if name == "uncertain" {
			objectValue(input.Get("effect")).Set("kind", "display-request")
		}
		if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", name, "input", input)); err != nil {
			t.Fatal(err)
		}
		reply := waitNativePhysicalReceipt(t, provider, name)
		frames[name] = j.New("domain", "playbook-action", "user", "user-1", "callId", "original:action:"+name,
			"physical", j.New("id", name, "receipt", reply.Get("receipt")), "physicalReply", reply)
	}
	frames["parent"].Set("processes", []any{frames["uncertain"].Get("callId")})
	for _, frame := range frames {
		provider.observations.observe(j.New("pending", frame))
	}
	cursor := j.New("accepted", "Original uncertain cursor")
	a := &playbookActions{p: &playbookPump{x: x, user: "user-1", frame: j.New("domain", "playbook-execution", "callId", "original", "cursor", cursor)}}
	if err := a.finishSavedActions("original"); err != nil {
		t.Fatal(err)
	}
	if len(provider.calls.inventory("user-1")) != 3 {
		t.Fatal("receipt retired before the canonical terminal checkpoint")
	}
	a.p.frame.Set("completed", j.New("status", "cancelled"))
	if err := a.finishSavedActions("original"); err != nil {
		t.Fatal(err)
	}
	remaining := provider.calls.inventory("user-1")
	if len(remaining) != 2 {
		t.Fatal("cancelled checkpoint discarded uncertain work or retained a confirmed leaf", len(remaining))
	}
	if !j.DeepEqual(a.p.frame.Get("cursor"), cursor) {
		t.Fatal("terminal compaction discarded the uncertain action tree's original cursor")
	}
	for _, value := range remaining {
		row := objectValue(value)
		if row.Get("id") != "parent" && row.Get("id") != "uncertain" {
			t.Fatal("wrong action retired", row.Get("id"))
		}
		// Explicit fixture teardown after proving automatic cleanup preserved
		// the uncertain provider outcome and its parent's receipt.
		if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", row.Get("id"), "receipt", row.Get("receipt"))); err != nil {
			t.Fatal(err)
		}
	}
}
