package conversations

import (
	"bytes"
	"crypto/rand"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"sync"
)

// Owner serializes the existing request protocol when embedded in Core. All
// HTTP and remaining execution-host callers use this same writer and guard.
// The surviving execution host retains Checkpoint across a Core replacement.
type Owner struct {
	mu             sync.Mutex
	guard          *Object
	version        uint64
	host           string
	grants         *Object
	restored       bool
	summaries      *Object
	jobs           *Object
	summaryVersion uint64
	push           *pushDeliveryRuntime
	pushState      *Object
	pushStopped    bool
}

func (o *Owner) Observe(checkpoint *Object) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.observe(checkpoint)
}

func (o *Owner) observe(checkpoint *Object) {
	o.observeJobs(checkpoint)
	if o.push == nil && o.pushState == nil && checkpoint.Get("push") != nil {
		o.pushState = obj(clone(checkpoint.Get("push")))
		if o.pushState.Get("running") == false {
			o.pushStopped = true
		}
	}
	if !o.restored && checkpoint != nil && (checkpoint.Get("guard") != nil || str(checkpoint.Get("host")) != "") {
		o.guard = obj(clone(checkpoint.Get("guard")))
		o.grants = obj(clone(checkpoint.Get("grants")))
		o.host = str(checkpoint.Get("host"))
		o.version = max(o.version, uint64(num(checkpoint.Get("version"))))
		o.restored = true
	}
}

// Grants follow the live execution host's lifetime, including Go-only restart.
func (o *Owner) BindHost(host string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.bindHost(host)
}
func (o *Owner) bindHost(host string) {
	if host != "" && host != o.host {
		o.host, o.grants = host, New()
		o.restored = true
		o.version++
	}
}
func (o *Owner) unlocked(user string) []any {
	result := []any{}
	grants := obj(o.grants.Get(user))
	for _, id := range grants.Keys() {
		if obj(grants.Get(id)).Get("unlocked") == true {
			result = append(result, id)
		}
	}
	return result
}
func (o *Owner) access(q *Object) any {
	user, id := str(q.Get("userId")), str(q.Get("sessionId"))
	if q.Get("command") == "list" {
		return o.unlocked(user)
	}
	if o.grants == nil {
		o.grants = New()
	}
	grants := o.grants.Ensure(user)
	switch q.Get("command") {
	case "begin":
		before := o.unlocked(user)
		token := rand.Text()
		if q.Get("change") == "lock" {
			grants.Del(id)
		} else {
			grants.Set(id, New("unlocked", obj(grants.Get(id)).Get("unlocked") == true, "token", token))
		}
		return New("unlocked", before, "slot", token)
	case "finish":
		grant := obj(grants.Get(id))
		if grant.Get("token") != q.Get("slot") {
			return nil
		}
		result := obj(q.Get("result"))
		if q.Get("failed") != true && result.Has("grant") && (q.Get("background") != true || result.Get("grant") == false) {
			grant.Set("unlocked", result.Get("grant") == true)
		}
		if grant.Get("unlocked") != true {
			grants.Del(id)
		}
	case "forget":
		grants.Del(id)
	}
	return nil
}

func (o *Owner) Checkpoint() *Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.checkpoint()
}

func (o *Owner) checkpoint() *Object {
	o.capturePush()
	return New("guard", clone(o.guard), "version", float64(o.version), "host", o.host, "grants", clone(o.grants), "push", clone(o.pushState), "jobs", clone(o.jobs))
}

// Call retains the original value/error envelope, including special-number
// encodings inside native transitions. It never invokes execution callbacks.
func (o *Owner) Call(input *Object, checkpoint *Object) (reply *Object) {
	return o.call(input, checkpoint, false)
}

func (o *Owner) call(input *Object, checkpoint *Object, nativeJob bool) (reply *Object) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.callLocked(input, checkpoint, nativeJob)
}

func (o *Owner) callLocked(input *Object, checkpoint *Object, nativeJob bool) (reply *Object) {
	o.capturePush()
	o.observe(checkpoint)
	defer func() {
		if failure := recover(); failure != nil {
			reply = New("error", fmt.Sprint(failure))
		}
		o.captureJobs(input)
		o.syncPushGuard(input.Get("action") == "notification" && (input.Get("command") == "post" || input.Get("command") == "register"))
		if !nativeJob {
			reply.Set("checkpoint", o.checkpoint())
		}
	}()
	q := obj(clone(input))
	if q == nil {
		return New("error", "Expected conversation request")
	}
	o.restoreJobs(q)
	if nativeJob && !q.Has("retained") {
		// A native caller has already restored this owner's observations. Only
		// an unknown root can lack retained guards; initialize it atomically
		// with that decision, before another caller can supply newer guards.
		q.Set("retained", []any{})
	}
	o.bindHost(str(q.Get("executionHost")))
	if q.Get("op") == "access" {
		before := clone(o.grants)
		value := o.access(q)
		if !j.DeepEqual(before, o.grants) {
			o.version++
		}
		return New("value", value)
	}
	if q.Get("action") == "inspect" {
		grants := New("clara", o.unlocked("clara"))
		if primary := str(q.Get("primaryUserId")); primary != "" {
			grants.Set(primary, o.unlocked(primary))
		}
		q.Set("unlocked", grants)
	} else if str(q.Get("userId")) != "" && !(q.Get("action") == "privacy" && q.Get("command") == "prepare" && q.Get("change") == "lock") {
		q.Set("unlocked", o.unlocked(str(q.Get("userId"))))
	}
	// Raw document callers use the same observed directories as transitions.
	// In particular, root(create) cannot replace a missing known chat store.
	directory := ""
	switch q.Get("op") {
	case "root", "path", "files", "read", "raw", "read-metadata", "write", "compact-record", "place", "fingerprint", "remove", "next-id", "seed-ids", "confirm-publication":
		directory = str(q.Get("directory"))
	}
	var raw *autonomyRequest
	if directory != "" {
		if o.guard == nil {
			o.guard = New("directories", New(), "files", New())
		}
		raw = &autonomyRequest{guard: o.guard}
		known := len(obj(o.guard.Get("directories")).Keys())
		defer func() {
			if len(obj(o.guard.Get("directories")).Keys()) != known {
				o.version++
				o.restored = true
			}
		}()
		if err := raw.chatDirectories(directory); err != nil {
			return New("error", err.Error(), "storage", true)
		}
	}
	if o.guard != nil {
		q.Set("guard", clone(o.guard))
	}
	if o.summaries == nil {
		o.summaries = New()
	}
	application := q.Get("op") == "autonomy" && (q.Get("action") == "application" || q.Get("action") == "tool-messages")
	cacheRead := q.Get("op") == "read" || application
	var before []byte
	if cacheRead {
		before = Encode(o.summaries)
	}
	if application {
		q.Set("sessionSummaries", o.summaries)
	}
	value, err := Run(q)
	if err == nil && raw != nil {
		if err := raw.chatDirectories(directory); err != nil {
			return New("error", err.Error(), "storage", true)
		}
	}
	summariesChanged := false
	if cacheRead {
		if q.Get("op") == "read" && obj(obj(value).Get("chat")) != nil {
			row := sessionRecord(obj(obj(value).Get("chat"))).Without("latest_message", "history_error")
			o.summaries.Ensure(str(q.Get("directory"))).Set(str(q.Get("id")), row)
		}
		summariesChanged = !bytes.Equal(before, Encode(o.summaries))
		if summariesChanged {
			o.version++
			o.summaryVersion = o.version
		}
	}
	if err != nil {
		return New("error", err.Error())
	}
	if state := obj(value); state != nil && obj(state.Get("guard")) != nil {
		if !j.DeepEqual(o.guard, state.Get("guard")) {
			o.guard = obj(clone(state.Get("guard")))
			o.version++
		}
		o.restored = true
	}
	reply = New("value", value)
	if summariesChanged {
		reply.Set("sessionSummaries", o.summaryCheckpoint())
	}
	return reply
}

// Session headers are cached once by the native owner so damaged files retain
// their last readable name/privacy/archive facts. Full snapshots travel only
// with header/document reads, never with streaming/job calculations.
func (o *Owner) summaryCheckpoint() *Object {
	return New("version", float64(o.summaryVersion), "records", clone(o.summaries))
}
func (o *Owner) SummaryCheckpoint() *Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.summaryCheckpoint()
}
func (o *Owner) ObserveSummaries(checkpoint *Object) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if checkpoint == nil {
		return
	}
	if o.summaries == nil {
		o.summaries = New()
	}
	for _, directory := range obj(checkpoint.Get("records")).Keys() {
		known := o.summaries.Ensure(directory)
		incoming := obj(obj(checkpoint.Get("records")).Get(directory))
		for _, id := range incoming.Keys() {
			if !known.Has(id) {
				known.Set(id, clone(incoming.Get(id)))
			}
		}
	}
	incomingVersion := uint64(num(checkpoint.Get("version")))
	o.version = max(o.version, incomingVersion)
	o.summaryVersion = max(o.summaryVersion, incomingVersion)
}
