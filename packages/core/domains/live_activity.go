package domains

import (
	"context"
	"sort"
	"sync"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// activityBus is the application activity ledger, shared by SSE, WebSocket and
// native run views. Transient events reach connected observers without entering
// replay history. A disconnected observer owns no execution or cancellation.
type activityBus struct {
	mu           sync.Mutex
	instance     string
	next         uint64
	history      []*j.Object
	pending      []*j.Object
	subscribers  map[*activitySubscription]struct{}
	publications map[string]*j.Object
	changed      chan struct{}
}

type activitySubscription struct {
	bus        *activityBus
	user       string
	cursor     uint64
	replay     []*j.Object
	wake       chan struct{}
	closed     bool
	id         string
	ack        uint64
	consumer   string
	internal   bool
	replayOnly bool
	cutoff     *uint64
}

func newActivityBus() *activityBus {
	return &activityBus{instance: uuid(), next: 1, subscribers: map[*activitySubscription]struct{}{}, publications: map[string]*j.Object{}, changed: make(chan struct{})}
}

// EmitActivity publishes application lifecycle events through the same native
// activity owner and internal-consumer acknowledgements as other producers.
func (h *Handler) EmitActivity(event *j.Object) {
	h.emitLifecycle(h.done, event)
}

func (h *Handler) emitLifecycle(ctx context.Context, event *j.Object) {
	id := "lifecycle:" + uuid()
	for ctx.Err() == nil {
		// Lifecycle failures can precede the execution host becoming available.
		// Restore original guards before starting any event consumer.
		if err := h.restoreObservations(ctx); err == nil {
			h.publishRunActivity(ctx, h.defaultUser, id, event, true)
			h.forgetRunActivity(h.defaultUser, id)
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func copyActivity(value *j.Object) *j.Object {
	// Activity values cross goroutine/caller boundaries; no consumer may mutate
	// another observer's event or the canonical replay envelope.
	return objectValue(j.Clone(value))
}

func (b *activityBus) emit(event *j.Object, retain bool) *j.Object {
	b.mu.Lock()
	defer b.mu.Unlock()
	return copyActivity(b.emitLocked(event, retain))
}

func (b *activityBus) emitLocked(event *j.Object, retain bool) *j.Object {
	kind := stringValue(event.Get("type"))
	if j.Trim(kind) == "" {
		kind = "activity"
	}
	ts := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	input := copyActivity(event).Merge(j.New("type", kind, "ts", ts))
	envelope := j.New("seq", float64(b.next), "ts", ts, "type", kind, "event", input, "publicationId", uuid())
	b.next++
	if retain {
		b.history = append(b.history, envelope)
		if len(b.history) > 5000 {
			b.history[0] = nil
			b.history = b.history[1:]
		}
	}
	if len(b.subscribers) > 0 {
		for sub := range b.subscribers {
			if !sub.replayOnly {
				b.pending = append(b.pending, envelope)
				break
			}
		}
		for sub := range b.subscribers {
			select {
			case sub.wake <- struct{}{}:
			default:
			}
		}
	}
	return envelope
}

// Stop waiting with the producing observer, while keeping the publication's
// identity for its replacement and the existing internal-consumer receipt.
func (h *Handler) publishRunActivity(ctx context.Context, user, id string, event *j.Object, retain bool) *j.Object {
	// A newly configured profile can publish before the periodic user refresh.
	// Attach its native consumer before accepting that first private publication.
	if user != "" {
		if valid, err := h.userID(user); err == nil {
			h.startAutomationBridge(h.rawAutomationScope(valid))
		}
	}
	b := h.activity
	b.mu.Lock()
	key := user + ":" + id
	envelope := b.publications[key]
	if envelope == nil {
		envelope = b.emitLocked(event, retain)
		envelope.Set("publicationId", key)
		b.publications[key] = copyActivity(envelope)
	}
	b.mu.Unlock()
	_ = b.delivered(ctx, envelope)
	return copyActivity(envelope)
}

// Internal consumers acknowledge receipt after their remaining M5 callback has
// accepted the event. Browser observers never hold up an activity producer.
func (b *activityBus) delivered(ctx context.Context, event *j.Object) error {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	seq := uint64(contextNumber(event.Get("seq")))
	for {
		b.mu.Lock()
		ready := true
		for sub := range b.subscribers {
			if sub.internal && activityVisible(event, sub.user) && seq > sub.ack && (sub.cutoff == nil || seq <= *sub.cutoff) {
				if sub.consumer != "" && storage.WriterExited(sub.consumer) {
					sub.closed = true
					delete(b.subscribers, sub)
					continue
				}
				ready = false
			}
		}
		changed := b.changed
		b.mu.Unlock()
		if ready {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
		case <-ticker.C:
		}
	}
}

func (b *activityBus) signal() { close(b.changed); b.changed = make(chan struct{}) }

func (h *Handler) forgetRunActivity(user, id string) {
	h.activity.mu.Lock()
	delete(h.activity.publications, user+":"+id)
	h.activity.mu.Unlock()
}

func activityVisible(event *j.Object, user string) bool {
	owner, scoped := objectValue(event.Get("event")).Get("userId").(string)
	return !scoped || owner == user
}

func activityCursor(value any) uint64 {
	if n, ok := liveInteger(value); ok && n >= 0 {
		return uint64(n)
	}
	return 0
}

func (b *activityBus) state() *j.Object {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.stateLocked()
}

func (b *activityBus) stateLocked() *j.Object {
	first := float64(b.next)
	if len(b.history) > 0 {
		first = contextNumber(b.history[0].Get("seq"))
	}
	return j.New("instance", b.instance, "first", first, "last", float64(b.next-1))
}

func (b *activityBus) recent(user string, since uint64) []any {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.recentLocked(user, since)
}

func (b *activityBus) recentLocked(user string, since uint64) []any {
	events := []any{}
	for _, event := range b.history {
		if uint64(contextNumber(event.Get("seq"))) > since && activityVisible(event, user) {
			events = append(events, copyActivity(event))
		}
	}
	return events
}

// Subscribe captures replay and registers its future cursor under the same lock.
// A nil cursor subscribes to future events only, as the internal listeners do.
func (b *activityBus) subscribe(user string, since *uint64) *activitySubscription {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.subscribeLocked(user, since)
}

func (b *activityBus) subscribeLocked(user string, since *uint64) *activitySubscription {
	sub := &activitySubscription{bus: b, user: user, id: uuid(), cursor: b.next - 1, wake: make(chan struct{}, 1)}
	sub.ack = sub.cursor
	if since != nil {
		for _, value := range b.recentLocked(user, *since) {
			sub.replay = append(sub.replay, objectValue(value))
		}
	}
	b.subscribers[sub] = struct{}{}
	return sub
}

func (b *activityBus) subscribeInternal(user, consumer string) *activitySubscription {
	b.mu.Lock()
	defer b.mu.Unlock()
	sub := b.subscribeLocked(user, nil)
	sub.internal, sub.consumer = true, consumer
	return sub
}

func (b *activityBus) subscribeSocket(user, instance string, after int64) (*activitySubscription, *j.Object, string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	state := b.stateLocked()
	reason := ""
	if instance != "" && instance != b.instance {
		reason = "restart"
	} else if float64(after) > contextNumber(state.Get("last")) {
		reason = "invalid"
	} else if after > 0 && float64(after) < contextNumber(state.Get("first"))-1 {
		reason = "expired"
	}
	if reason != "" {
		after = int64(b.next - 1)
	}
	cursor := uint64(max(0, after))
	sub := b.subscribeLocked(user, nil)
	sub.replayOnly, sub.cursor = true, cursor
	return sub, state, reason
}

func (b *activityBus) subscription(user, id string) *activitySubscription {
	b.mu.Lock()
	defer b.mu.Unlock()
	for sub := range b.subscribers {
		if sub.user == user && sub.id == id {
			return sub
		}
	}
	return nil
}

func (s *activitySubscription) drain() []any {
	b := s.bus
	b.mu.Lock()
	defer b.mu.Unlock()
	events := []any{}
	if s.closed {
		return events
	}
	for _, event := range s.replay {
		events = append(events, copyActivity(event))
	}
	s.replay = nil
	end := b.next - 1
	if s.cutoff != nil {
		end = min(end, *s.cutoff)
	}
	for _, event := range b.pending {
		seq := uint64(contextNumber(event.Get("seq")))
		if seq > s.cursor && seq <= end && activityVisible(event, s.user) {
			events = append(events, copyActivity(event))
		}
	}
	s.cursor = end
	b.trim()
	return events
}

// WebSocket activity follows the bounded retained history. A lagging cursor
// resets instead of retaining an unbounded queue behind its ACK window.
func (s *activitySubscription) socketNext(after int) (*j.Object, *j.Object, int) {
	b := s.bus
	b.mu.Lock()
	defer b.mu.Unlock()
	state := b.stateLocked()
	last := int(b.next - 1)
	if after > 0 && float64(after) < contextNumber(state.Get("first"))-1 {
		return nil, state, last
	}
	start := sort.Search(len(b.history), func(index int) bool { return contextNumber(b.history[index].Get("seq")) > float64(after) })
	for _, event := range b.history[start:] {
		if activityVisible(event, s.user) {
			return copyActivity(event), nil, int(contextNumber(event.Get("seq")))
		}
	}
	return nil, nil, last
}

func (s *activitySubscription) close() {
	b := s.bus
	b.mu.Lock()
	defer b.mu.Unlock()
	if s.closed {
		return
	}
	s.closed, s.replay = true, nil
	delete(b.subscribers, s)
	b.signal()
	b.trim()
}

func (s *activitySubscription) beginDrain() {
	s.bus.mu.Lock()
	defer s.bus.mu.Unlock()
	if s.cutoff == nil {
		end := s.bus.next - 1
		s.cutoff = &end
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *activitySubscription) drained() bool {
	s.bus.mu.Lock()
	defer s.bus.mu.Unlock()
	if s.cutoff == nil {
		return false
	}
	for _, event := range s.bus.pending {
		seq := uint64(contextNumber(event.Get("seq")))
		if seq > s.ack && seq <= *s.cutoff && activityVisible(event, s.user) {
			return false
		}
	}
	return s.cursor >= *s.cutoff
}

// Pending holds references only until every connected observer has consumed
// them. The separately bounded replay history keeps its predecessor's 5000 rows.
func (b *activityBus) trim() {
	oldest := b.next - 1
	for sub := range b.subscribers {
		if sub.replayOnly {
			continue
		}
		cursor := sub.cursor
		if sub.internal {
			cursor = min(cursor, sub.ack)
		}
		oldest = min(oldest, cursor)
	}
	start := 0
	for start < len(b.pending) && uint64(contextNumber(b.pending[start].Get("seq"))) <= oldest {
		b.pending[start] = nil
		start++
	}
	b.pending = b.pending[start:]
}
