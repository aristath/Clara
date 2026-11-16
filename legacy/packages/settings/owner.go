package settings

import (
	"os"
	"reflect"
	"sort"
	"sync"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Owner retains observations and accepted saves for the application lifetime.
// Reads remain independent while a particular record is waiting for repair.
type Owner struct {
	mu            sync.Mutex
	states        map[string]*recordState
	writes        map[string]*settingsTurn
	calls         map[string]*settingsCall
	confirmations map[string]*j.Object
	stop          chan struct{}
	closed        bool
	version       uint64
}

type settingsCall struct {
	sync.Mutex
	path     string
	turn     *settingsTurn
	plan     *j.Object
	finished bool
}

type settingsTurn struct {
	previous *settingsTurn
	done     chan struct{}
}

func recordPath(q *j.Object) string {
	if q.Get("op") == "save-user" || q.Get("op") == "publish" && object(q.Get("plan")).Get("kind") == "user" || q.Get("op") == "confirm" && q.Get("kind") == "user" {
		return text(q.Get("userPath"))
	}
	return text(q.Get("devicePath"))
}

func (o *Owner) enqueueLocked(path string) *settingsTurn {
	if o.writes == nil {
		o.writes = map[string]*settingsTurn{}
	}
	turn := &settingsTurn{previous: o.writes[path], done: make(chan struct{})}
	o.writes[path] = turn
	return turn
}

func (o *Owner) finish(path string, turn *settingsTurn) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.writes[path] == turn {
		delete(o.writes, path)
	}
	close(turn.done)
}

func (o *Owner) run(q *j.Object) *j.Object {
	q = q.Copy()
	o.mu.Lock()
	states := []any{}
	for _, key := range []string{"devicePath", "userPath"} {
		if state := o.states[text(q.Get(key))]; state != nil {
			states = append(states, stateValue(state))
		}
	}
	q.Set("states", states)
	o.mu.Unlock()
	reply := Run(q)
	o.mu.Lock()
	defer o.mu.Unlock()
	o.remember(array(reply.Get("states")))
	return reply
}

func (o *Owner) remember(states []any) {
	if o.states == nil {
		o.states = map[string]*recordState{}
	}
	for _, value := range states {
		state := stateFrom(object(value))
		if state.Path == "" {
			continue
		}
		if previous := o.states[state.Path]; previous != nil {
			state.Known = state.Known || previous.Known
			if previous.Directory != nil && (state.Directory == nil || len(previous.Directory.Path) >= len(state.Directory.Path)) {
				state.Directory = previous.Directory
			}
		}
		if !reflect.DeepEqual(o.states[state.Path], state) {
			o.states[state.Path] = state
			o.version++
		}
	}
}

// Observe restores opaque known-record observations carried by an execution
// caller. Missing storage cannot become defaults after the application reconnects.
func (o *Owner) Observe(checkpoint *j.Object) {
	o.mu.Lock()
	stale := checkpoint.Get("owner") == storage.WriterIdentity(os.Getpid()) && number(checkpoint.Get("version")) < float64(o.version)
	o.remember(array(checkpoint.Get("states")))
	if checkpoint.Get("owner") == storage.WriterIdentity(os.Getpid()) {
		if version, ok := checkpoint.Get("version").(float64); ok && version > float64(o.version) {
			o.version = uint64(version)
		}
	}
	o.mu.Unlock()
	if !stale {
		for _, value := range array(checkpoint.Get("confirmations")) {
			if q := object(value); q != nil {
				o.queueConfirmation(q)
			}
		}
	}
}

func (o *Owner) Checkpoint() *j.Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	states := []any{}
	paths := make([]string, 0, len(o.states))
	for path := range o.states {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		states = append(states, stateValue(o.states[path]))
	}
	confirmations := []any{}
	paths = paths[:0]
	for path := range o.confirmations {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		confirmations = append(confirmations, j.Clone(o.confirmations[path]))
	}
	return j.New("owner", storage.WriterIdentity(os.Getpid()), "version", float64(o.version), "states", states, "confirmations", confirmations)
}

// Step publishes an already captured plan or prepares a continuation. Callers
// retain that opaque plan before requesting publication, so reply recovery uses
// the existing canonical receipt even when the application owner was replaced.
func (o *Owner) Step(q *j.Object) *j.Object {
	if q.Get("op") == "confirm" {
		return o.run(q)
	}
	call, problem := o.call(q)
	if problem != nil {
		return problem
	}
	call.Lock()
	defer call.Unlock()
	if call.finished {
		if q.Get("op") == "publish" {
			return o.run(q)
		}
		return j.New("plan", call.plan)
	}
	if call.turn.previous != nil {
		<-call.turn.previous.done
	}
	var reply *j.Object
	if q.Get("op") != "publish" && call.plan != nil {
		return j.New("plan", call.plan)
	}
	if q.Get("op") == "publish" && call.plan != nil {
		q = q.Copy()
		q.Set("plan", call.plan)
	}
	reply = o.run(q)
	if plan := object(reply.Get("plan")); plan != nil && reply.Get("error") == nil {
		call.plan = plan
		return reply
	}
	if reply.Get("retryable") == true && reply.Get("published") != true {
		return reply
	}
	if reply.Get("published") == true && reply.Get("error") != nil {
		o.confirmLater(q, call.plan)
	}
	call.finished = true
	o.finish(call.path, call.turn)
	o.mu.Lock()
	id := text(q.Get("callId"))
	if o.calls[id] == call {
		delete(o.calls, id)
	}
	o.mu.Unlock()
	return reply
}

func (o *Owner) call(q *j.Object) (*settingsCall, *j.Object) {
	id := text(q.Get("callId"))
	if id == "" {
		return nil, j.New("error", "Settings write requires its invocation identity")
	}
	path := recordPath(q)
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.calls == nil {
		o.calls = map[string]*settingsCall{}
	}
	call := o.calls[id]
	if call == nil {
		call = &settingsCall{path: path, turn: o.enqueueLocked(path), plan: object(q.Get("plan"))}
		o.calls[id] = call
	}
	if call.path != path {
		return nil, j.New("error", "Settings invocation belongs to another record")
	}
	return call, nil
}

// Retain queues a surviving caller's plan before admitting new editor saves.
func (o *Owner) Retain(q *j.Object) *j.Object {
	if q.Get("plan") == nil {
		return nil
	}
	_, problem := o.call(q)
	return problem
}

// Call completes preparation/publication once. The prepared file is itself the
// recovery receipt; retries never reapply a save over a newer configuration.
func (o *Owner) Call(q *j.Object) *j.Object {
	return o.Save(q, nil)
}

// Save lets the application retain a prepared editor write before publication.
// Reads and native callers without a surviving host use the same owner directly.
func (o *Owner) Save(q *j.Object, retain func(*j.Object) error) *j.Object {
	switch text(q.Get("op")) {
	case "save-device", "save-editor", "set-subconscious", "save-user", "write-device":
		path := recordPath(q)
		o.mu.Lock()
		turn := o.enqueueLocked(path)
		o.mu.Unlock()
		if turn.previous != nil {
			<-turn.previous.done
		}
		defer o.finish(path, turn)
	default:
		return o.run(q)
	}
	return o.complete(q, retain)
}

// UpdateDevice applies an operator edit to the latest raw record in the same
// queue as editor saves. Unknown fields and intervening unrelated edits survive.
func (o *Owner) UpdateDevice(path string, update func(*j.Object) error) *j.Object {
	o.mu.Lock()
	turn := o.enqueueLocked(path)
	o.mu.Unlock()
	if turn.previous != nil {
		<-turn.previous.done
	}
	defer o.finish(path, turn)
	q := j.New("op", "read-device", "devicePath", path)
	reply := o.run(q)
	if reply.Get("error") != nil {
		return reply
	}
	value := object(j.Clone(reply.Get("result")))
	if value == nil {
		return j.New("error", "Device settings must contain a JSON object")
	}
	if err := update(value); err != nil {
		return j.New("error", err.Error())
	}
	q.Set("op", "write-device")
	q.Set("value", value)
	return o.complete(q, nil)
}

func (o *Owner) complete(q *j.Object, retain func(*j.Object) error) *j.Object {
	reply := o.run(q)
	plan := object(reply.Get("plan"))
	if reply.Get("error") != nil || plan == nil {
		return reply
	}
	if retain != nil {
		for retain(plan) != nil {
			time.Sleep(250 * time.Millisecond)
		}
	}
	publication := q.Copy()
	publication.Set("op", "publish")
	publication.Set("plan", plan)
	for {
		reply = o.run(publication)
		if reply.Get("error") == nil || reply.Get("retryable") != true {
			return reply
		}
		if reply.Get("published") == true {
			o.confirmLater(q, plan)
			return reply
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func (o *Owner) confirmLater(q, plan *j.Object) {
	o.queueConfirmation(j.New("op", "confirm", "kind", plan.Get("kind"), "devicePath", q.Get("devicePath"), "userPath", q.Get("userPath")))
}

// Confirmation is read/flush-only: newer saves may proceed, and the opaque
// observation checkpoint carries this work across application-owner replacement.
func (o *Owner) queueConfirmation(q *j.Object) {
	path := recordPath(q)
	if path == "" || q.Get("kind") != "device" && q.Get("kind") != "user" {
		return
	}
	o.mu.Lock()
	if o.closed || o.confirmations[path] != nil {
		o.mu.Unlock()
		return
	}
	if o.confirmations == nil {
		o.confirmations = map[string]*j.Object{}
	}
	if o.stop == nil {
		o.stop = make(chan struct{})
	}
	stop := o.stop
	o.confirmations[path] = q
	o.version++
	o.mu.Unlock()
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			reply := o.run(q)
			if reply.Get("error") == nil {
				o.mu.Lock()
				delete(o.confirmations, path)
				o.version++
				o.mu.Unlock()
				return
			}
			delay := time.NewTimer(250 * time.Millisecond)
			select {
			case <-stop:
				delay.Stop()
				return
			case <-delay.C:
			}
		}
	}()
}

func (o *Owner) Close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.closed {
		o.closed = true
		if o.stop != nil {
			close(o.stop)
		}
	}
}
