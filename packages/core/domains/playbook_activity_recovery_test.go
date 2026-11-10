package domains

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookFinishActivityKeepsItsIdentityAfterLostCompletionAcknowledgement(t *testing.T) {
	for _, keepBus := range []bool{false, true} {
		t.Run(map[bool]string{false: "lost-activity-bus", true: "surviving-activity-bus"}[keepBus], func(t *testing.T) {
			f := newPlaybookPumpFixture(t, true)
			h := f.pump.x.handler
			original := h.effect
			lost := false
			h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
				if action == "domainObservations" && objectValue(objectValue(input).Get("pending")).Get("completed") != nil && !lost {
					lost = true
					if err := f.pump.x.host.Detach(context.Background()); err != nil {
						return nil, err
					}
					return nil, errors.New("completion acknowledgement lost after lifecycle publication")
				}
				return original(ctx, action, user, input)
			}
			book := objectValue(f.request.Get("playbook"))
			if _, err := f.pump.finishRun(t.Context(), book, "done", nil, false); err == nil || !lost {
				t.Fatal("fixture did not lose the original completion acknowledgement", err)
			}
			events := h.activity.recent("user-1", 0)
			if len(events) != 1 {
				t.Fatal("first terminal activity was not published once", events)
			}
			publication := objectValue(events[0]).Get("publicationId")
			retained := objectValue(j.Clone(f.retained))
			if retained.Get("terminal") == nil || retained.Get("completed") != nil {
				t.Fatal("fixture did not retain the unfinished terminal publication", string(j.Encode(retained)))
			}
			bus := h.activity
			h.Close()
			h = New(h.root, "", "user-1", h.effect)
			t.Cleanup(h.Close)
			if keepBus {
				h.activity = bus
			}
			x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
			if err != nil {
				t.Fatal(err)
			}
			p := &playbookPump{x: x, user: "user-1", frame: retained}
			if _, err := p.finishRun(t.Context(), book, "done", nil, false); err != nil {
				t.Fatal("terminal publication did not recover", err)
			}
			events = h.activity.recent("user-1", 0)
			if len(events) != 1 || objectValue(events[0]).Get("publicationId") != publication {
				t.Fatal("repair duplicated lifecycle activity or changed its automation identity", string(j.Encode(events)), publication)
			}
			if len(h.activity.publications) != 0 {
				t.Fatal("completed playbook retained unnecessary activity deduplication state")
			}
		})
	}
}

func TestPlaybookActivityWaitEndsWithItsExecutionObserver(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newPlaybookPumpFixture(t, true)
		h := f.pump.x.handler
		sub := h.activity.subscribeInternal("user-1", "")
		defer sub.close()
		finished := make(chan struct{})
		go func() {
			f.pump.activity(objectValue(f.request.Get("playbook")), "playbook.started", nil)
			close(finished)
		}()
		synctest.Wait()
		if len(sub.drain()) != 1 {
			t.Fatal("original internal activity was not delivered")
		}
		select {
		case <-finished:
			t.Fatal("activity publication advanced before its internal acknowledgement")
		default:
		}
		if err := f.pump.x.host.Detach(t.Context()); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		select {
		case <-finished:
		default:
			t.Fatal("replaced execution observer remained trapped behind activity acknowledgement")
		}
	})
}

func TestPlaybookActivityIdentitiesFitTheExistingOutboxForLongNestedInvocations(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	p := f.pump
	event := j.New("type", "node:complete", "id", "step", "output", "Accepted output")
	for _, sequence := range []string{"first", "first", "second"} {
		p.eventActivity(objectValue(f.request.Get("playbook")), event, strings.Repeat("nested-child:", 100)+sequence)
	}
	events := p.x.handler.activity.recent("user-1", 0)
	if len(events) != 4 {
		t.Fatal("activity identity collapsed different emissions or repeated an accepted one", len(events))
	}
	for _, value := range events {
		if id := "clara:" + stringValue(objectValue(value).Get("publicationId")); len(id) > 200 {
			t.Fatal("nested activity cannot fit the existing automation outbox", len(id))
		}
	}
}

func TestPlaybookSavedStreamReplayStillPublishesItsPendingActivity(t *testing.T) {
	f := newPlaybookPumpFixture(t, true)
	p := f.pump
	event := j.New("type", "node:complete", "id", "step", "label", "Step", "output", "Accepted output")
	p.frame.Set("cursor", j.New("sequence", 7, "emission", j.New("event", event)))
	if _, err := p.stream("start", nil, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := p.stream("emit", event, ""); err != nil {
		t.Fatal(err)
	}
	// The original stream save is acknowledged, but the activity notification
	// has not happened. Recovery must still deliver it before retiring this
	// emission; emitting the saved stream a second time is unnecessary.
	if status, err := p.run(t.Context(), f.request, func(_ *j.Object, emit func(*j.Object) error) error {
		return emit(event)
	}); err != nil || status != "done" {
		t.Fatal("saved emission did not recover", status, err)
	}
	generic, specialized := 0, 0
	for _, value := range p.x.handler.activity.recent("user-1", 0) {
		switch objectValue(value).Get("type") {
		case "playbook.event":
			generic++
		case "playbook.step.finished":
			specialized++
		}
	}
	if generic != 1 || specialized != 1 {
		t.Fatal("saved stream replay lost its pending activity", generic, specialized)
	}
	state, _ := p.x.handler.watchPlaybookStream("physical", "run")
	if events := values(state.Get("events")); len(events) != 1 || events[0] != streamLine(event) {
		t.Fatal("activity recovery duplicated the saved stream", string(j.Encode(state)))
	}
}
