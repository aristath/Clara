package auth

import (
	"log"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Owner retains the application observations and prepared publications that used
// to live in the TS facade. One Core owns this for its canonical auth directory.
// Temporary pairing grants deliberately retain the existing owner-lifetime scope.
type Owner struct {
	mu                sync.Mutex
	root, defaultUser string
	state, mobile     *j.Object
	pending           map[string]*authPublication
	closed            bool
	run               func(*j.Object) *j.Object
}

type authPublication struct {
	request *j.Object
	timer   *time.Timer
	repair  bool
}

func NewOwner(root, defaultUser string) *Owner {
	return &Owner{root: root, defaultUser: defaultUser, state: j.New(), mobile: j.New(), pending: map[string]*authPublication{}, run: Run}
}

// Observe adopts only monotonic, opaque facts from a surviving execution owner.
// It does not read or initialize files, so reconnect cannot bootstrap over them.
func (o *Owner) Observe(state *j.Object) *j.Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.observe(j.New("state", state))
	return j.Clone(o.state).(*j.Object)
}

func (o *Owner) request(op string, args *j.Object) *j.Object {
	q := args.Copy()
	q.Set("root", o.root)
	q.Del("sharedRoot")
	q.Del("usersRoot")
	q.Set("defaultUser", o.defaultUser)
	q.Set("state", j.Clone(o.state))
	q.Set("op", op)
	if !q.Has("now") {
		q.Set("now", float64(time.Now().UnixMilli()))
	}
	return q
}

func (o *Owner) applyMobile(changes *j.Object) {
	for _, kind := range changes.Keys() {
		for _, key := range object(changes.Get(kind)).Keys() {
			value := object(changes.Get(kind)).Get(key)
			if value == nil {
				o.mobile.Ensure(kind).Del(key)
			} else {
				o.mobile.Ensure(kind).Set(key, j.Clone(value))
			}
		}
	}
}

func (o *Owner) observe(reply *j.Object) {
	state := object(reply.Get("state"))
	if o.state.Get("directory") == nil && state.Get("directory") != nil {
		o.state.Set("directory", j.Clone(state.Get("directory")))
	}
	for _, key := range []string{"securityKnown", "profilesKnown"} {
		if state.Get(key) == true {
			o.state.Set(key, true)
		}
	}
	o.applyMobile(object(reply.Get("mobile")))
	warnings, _ := reply.Get("warnings").([]any)
	for _, warning := range warnings {
		log.Print(warning)
	}
	if reply.Get("confirm") == true && o.pending["confirm"] == nil {
		p := &authPublication{request: o.request("confirm", j.New())}
		o.pending["confirm"] = p
		o.retry("confirm", p)
	}
}

func (o *Owner) finish(key string, p *authPublication, reply *j.Object) bool {
	o.observe(reply)
	p.request.Set("state", j.Clone(o.state))
	if !reply.Has("error") {
		if p.timer != nil {
			p.timer.Stop()
		}
		delete(o.pending, key)
		return true
	}
	p.repair = reply.Get("retryable") != true
	if p.repair {
		log.Printf("Authentication update retained; repair required: %s", text(reply.Get("error")))
	}
	return false
}

// Called with mu held. Each record retries independently; a damaged record must
// not block healthy reads or publication of an unrelated record.
func (o *Owner) retry(key string, p *authPublication) {
	if o.closed || p.timer != nil || p.repair {
		return
	}
	p.timer = time.AfterFunc(250*time.Millisecond, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		p.timer = nil
		if o.closed || o.pending[key] != p {
			return
		}
		if !o.finish(key, p, o.run(p.request)) {
			o.retry(key, p)
		}
	})
}

// Call prepares and publishes one existing domain operation. No plan or signing
// secret is exposed by the HTTP adapter; operation allowlists live at that boundary.
func (o *Owner) Call(op string, args *j.Object) *j.Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed {
		return j.New("error", "Authentication owner is stopping")
	}
	// Remaining long-lived execution consumers can carry opaque observations
	// across a Go-owner reconnect; they never evaluate or publish auth records.
	o.observe(j.New("state", args.Get("state")))
	q := o.request(op, args)
	if op == "mobile" {
		q.Set("mobile", j.Clone(o.mobile))
	}
	reply := o.run(q)
	o.observe(reply)
	if reply.Has("error") || object(reply.Get("plan")) == nil {
		return o.completed(op, reply)
	}
	plan := object(reply.Get("plan"))
	key := text(plan.Get("record"))
	if previous := o.pending[key]; previous != nil {
		applied := o.run(previous.request)
		if !o.finish(key, previous, applied) {
			o.retry(key, previous)
			return o.completed(op, applied)
		}
		q.Set("state", j.Clone(o.state))
		reply = o.run(q)
		o.observe(reply)
		plan = object(reply.Get("plan"))
		if reply.Has("error") || plan == nil {
			return o.completed(op, reply)
		}
	}
	p := &authPublication{request: o.request("publish", j.New("plan", plan))}
	o.pending[key] = p
	published := o.run(p.request)
	if !o.finish(key, p, published) {
		o.retry(key, p)
		if published.Get("pending") != true {
			return o.completed(op, published)
		}
		log.Print("Authentication update applied; final directory flush will retry")
	}
	return o.completed(op, j.New("result", published.Get("result"), "state", j.Clone(o.state)))
}

func (o *Owner) completed(op string, reply *j.Object) *j.Object {
	// A failed request can describe a replacement directory. Consumers must
	// retain the owner's original monotonic guard, never that failed snapshot.
	reply.Set("state", j.Clone(o.state))
	// A handoff can be prepared without a record write when a paired device's
	// last-seen value already matches. Activate it on either successful path,
	// never from a background publication retry that could resurrect consumption.
	if op == "mobile" && !reply.Has("error") {
		o.applyMobile(object(object(reply.Get("result")).Get("mobile")))
	}
	return reply
}

func (o *Owner) Close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closed = true
	for _, p := range o.pending {
		if p.timer != nil {
			p.timer.Stop()
		}
	}
}
