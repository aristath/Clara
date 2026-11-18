package domains

import (
	"fmt"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeActivityAtomicReplayAndLiveDeliveryPreservePrivacyAndTransientEvents(t *testing.T) {
	b := newActivityBus()
	b.emit(j.New("type", "saved", "userId", "user-1", "value", 1), true)
	b.emit(j.New("type", "private", "userId", "other"), true)
	zero := uint64(0)
	s := b.subscribe("user-1", &zero)
	defer s.close()
	b.emit(j.New("type", "transient", "userId", "user-1"), false)
	b.emit(j.New("type", "global"), true)
	events := s.drain()
	if len(events) != 3 {
		t.Fatal("replay/live gap or profile leak", string(j.Encode(events)))
	}
	want := []string{"saved", "transient", "global"}
	for i, value := range events {
		event := objectValue(value)
		if event.Get("type") != want[i] || event.Get("ts") != objectValue(event.Get("event")).Get("ts") {
			t.Fatal("envelope order/shape changed", string(j.Encode(events)))
		}
	}
	if len(s.drain()) != 0 || len(b.recent("user-1", 0)) != 2 {
		t.Fatal("transient notification was retained or delivered twice")
	}
	objectValue(events[0]).Set("type", "mutated")
	if objectValue(b.recent("user-1", 0)[0]).Get("type") != "saved" {
		t.Fatal("observer mutated retained history")
	}
	if len(b.pending) != 0 {
		t.Fatal("consumed live notifications were retained")
	}
}

func TestNativeActivityConcurrentEmittersKeepOneGlobalOrderForEveryObserver(t *testing.T) {
	b := newActivityBus()
	first, second := b.subscribe("user-1", nil), b.subscribe("user-1", nil)
	defer first.close()
	defer second.close()
	var workers sync.WaitGroup
	for i := range 32 {
		workers.Go(func() {
			for jx := range 20 {
				b.emit(j.New("type", "event", "producer", i, "text", fmt.Sprintf("%d:%d", i, jx)), true)
			}
		})
	}
	workers.Wait()
	left, right := first.drain(), second.drain()
	if len(left) != 640 || string(j.Encode(left)) != string(j.Encode(right)) {
		t.Fatal("observers disagreed about concurrent activity order")
	}
	for i, value := range left {
		if contextNumber(objectValue(value).Get("seq")) != float64(i+1) {
			t.Fatal("activity sequence changed order or skipped an emission")
		}
	}
}

func TestNativeActivityReplayExpiryDoesNotDropAlreadyConnectedObservers(t *testing.T) {
	b := newActivityBus()
	slow := b.subscribe("user-1", nil)
	defer slow.close()
	for range 5002 {
		b.emit(j.New("type", "retained"), true)
	}
	state := b.state()
	if state.Get("instance") == "" || contextNumber(state.Get("first")) != 3 || contextNumber(state.Get("last")) != 5002 {
		t.Fatal("reconnect expiry boundary changed", string(j.Encode(state)))
	}
	if len(b.recent("user-1", 0)) != 5000 || len(slow.drain()) != 5002 {
		t.Fatal("history expiry lost an event already queued for a connected observer")
	}
	slow.close()
	slow.close()
	b.emit(j.New("type", "completion"), false)
	if len(b.pending) != 0 || len(slow.drain()) != 0 {
		t.Fatal("disconnected observer retained notifications")
	}
}

func TestNativeActivitySocketUsesBoundedReplayWhileSSEKeepsLiveEvents(t *testing.T) {
	b := newActivityBus()
	b.emit(j.New("type", "first", "userId", "user-1"), true)
	socket, _, reason := b.subscribeSocket("user-1", b.instance, 1)
	defer socket.close()
	if reason != "" {
		t.Fatal("valid socket cursor reset", reason)
	}
	sse := b.subscribe("user-1", nil)
	defer sse.close()
	b.emit(j.New("type", "transient", "userId", "user-1"), false)
	b.emit(j.New("type", "private", "userId", "other"), true)
	b.emit(j.New("type", "visible", "userId", "user-1"), true)
	event, reset, cursor := socket.socketNext(1)
	if event == nil || event.Get("type") != "visible" || reset != nil || cursor != 4 {
		t.Fatal("socket leaked private/transient activity or lost retained activity", event, reset, cursor)
	}
	if events := sse.drain(); len(events) != 2 || objectValue(events[0]).Get("type") != "transient" {
		t.Fatal("socket replay policy removed live SSE notifications", events)
	}
	for range 5001 {
		b.emit(j.New("type", "retained"), true)
	}
	event, reset, cursor = socket.socketNext(cursor)
	if event != nil || reset == nil || cursor != 5005 || contextNumber(reset.Get("last")) != 5005 {
		t.Fatal("lagging connected socket silently truncated expired replay", event, reset, cursor)
	}
	if len(sse.drain()) != 5001 || len(b.pending) != 0 {
		t.Fatal("socket retained an unbounded queue or stole SSE notifications")
	}
	b.emit(j.New("type", "after-reset"), true)
	event, reset, cursor = socket.socketNext(cursor)
	if event == nil || event.Get("type") != "after-reset" || reset != nil || cursor != 5006 {
		t.Fatal("socket did not resume at reset cursor", event, reset, cursor)
	}
}

func TestNativeActivityDefaultsDoNotChangeInputOrRetainTransientHistory(t *testing.T) {
	b := newActivityBus()
	event := j.New("type", " ", "ts", "caller-time", "userId", 3)
	emitted := b.emit(event, false)
	if event.Get("ts") != "caller-time" || emitted.Get("type") != "activity" || len(b.recent("user-1", 0)) != 0 {
		t.Fatal("normalization mutated the caller or retained a transient event")
	}
	if !activityVisible(emitted, "user-1") || contextNumber(b.state().Get("first")) != 2 || contextNumber(b.state().Get("last")) != 1 {
		t.Fatal("global visibility or an empty replay boundary changed")
	}
}

func TestNativeActivityInternalReconnectAndShutdownDrainKeepUnacknowledgedEvents(t *testing.T) {
	b := newActivityBus()
	sub := b.subscribe("user-1", nil)
	sub.internal = true
	defer sub.close()
	first := b.emit(j.New("type", "accepted", "userId", "user-1"), false)
	if len(sub.drain()) != 1 || len(b.pending) != 1 {
		t.Fatal("sending an internal event discarded it before acknowledgement")
	}
	// A disconnected HTTP stream resumes the same subscription at its ACK.
	b.mu.Lock()
	sub.cursor = sub.ack
	b.mu.Unlock()
	replay := sub.drain()
	if len(replay) != 1 || objectValue(replay[0]).Get("publicationId") != first.Get("publicationId") {
		t.Fatal("stream reconnect lost an accepted event")
	}
	b.emit(j.New("type", "other-profile", "userId", "other"), false)
	sub.beginDrain()
	if sub.drained() {
		t.Fatal("shutdown discarded an unacknowledged callback")
	}
	b.emit(j.New("type", "after-drain", "userId", "user-1"), false)
	if got := sub.drain(); len(got) != 0 {
		t.Fatal("draining subscription accepted later work")
	}
	b.mu.Lock()
	sub.ack = uint64(contextNumber(first.Get("seq")))
	b.trim()
	b.mu.Unlock()
	if !sub.drained() {
		t.Fatal("an invisible event or later emission prevented completed drain")
	}
}
