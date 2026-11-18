package conversations

import (
	"context"
	j "github.com/aristath/go-storage/jsonvalue"
)

// NotificationRuntime shares the canonical writer and opaque checkpoint with
// every conversation caller. Only the Go application controls this lifecycle.
func (o *Owner) NotificationRuntime(config *Object, command string, authenticate PushAuthentication) *Object {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.capturePush()
	wake := command != "resume"
	if command == "start" {
		o.pushStopped = false
	} else if command == "stop" {
		o.pushStopped = true
	}
	if command == "resume" {
		command = "start"
		if o.pushStopped {
			command = "stop"
		}
	}
	if command == "config" {
		value, err := firebaseConfig(str(config.Get("firebasePath")))
		if err != nil {
			return New("error", err.Error())
		}
		return New("value", New("config", value, "ready", firebaseReady(str(config.Get("credentialPath")))))
	}
	if command == "wake" && o.push == nil {
		return New("value", New("done", true, "problems", New()))
	}
	autonomyMutex.Lock()
	r := o.push
	if r == nil || r.finished && command == "start" {
		r = newPushDeliveryRuntime(config, o.pushState, o.guard, command != "stop")
		r.authenticate, r.ownerMu = authenticate, &o.mu
		o.push = r
		go r.run()
	}
	if command == "start" && !r.running {
		r.authContext, r.stopAuth = context.WithCancel(context.Background())
		r.running = true
	}
	if command == "stop" {
		r.running = false
		r.stopAuth()
	}
	if wake {
		r.signal()
	}
	reply := New("value", New("done", r.finished, "problems", clone(r.problems)))
	autonomyMutex.Unlock()
	o.capturePush()
	return reply
}

func (o *Owner) capturePush() {
	if o.push == nil {
		return
	}
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	r := o.push
	state := New("running", !o.pushStopped, "auth", clone(r.authState), "pending", clone(r.pending))
	if !j.DeepEqual(state, o.pushState) || !j.DeepEqual(r.guard, o.guard) {
		o.version++
	}
	o.pushState, o.guard = state, obj(clone(r.guard))
}

// Callers hold Owner.mu; the sender and every direct reader share this guard.
func (o *Owner) syncPushGuard(wake bool) {
	if o.push == nil {
		return
	}
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	o.push.guard = obj(clone(o.guard))
	if wake {
		o.push.signal()
	}
}

// Quiesce before waiting for storage or observation transport to recover. No
// new sender is created, and accepted results can still finish settlement.
func (o *Owner) StopNotifications() <-chan struct{} {
	return o.stopNotifications(true)
}

// Replacing Go pauses physical delivery without changing the execution host's
// requested lifetime. Its replacement resumes from this same checkpoint.
func (o *Owner) CloseNotifications() <-chan struct{} {
	return o.stopNotifications(false)
}

func (o *Owner) stopNotifications(stop bool) <-chan struct{} {
	o.mu.Lock()
	defer o.mu.Unlock()
	if stop {
		o.pushStopped = true
	}
	if o.push != nil {
		autonomyMutex.Lock()
		o.push.running = false
		o.push.stopAuth()
		o.push.signal()
		autonomyMutex.Unlock()
		o.capturePush()
		return o.push.done
	}
	done := make(chan struct{})
	close(done)
	return done
}
