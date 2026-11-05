package conversations

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"time"

	auth "github.com/aristath/go-auth"
)

// Protected by the conversation owner's existing mutex. Network waits never hold it.
type pushDeliveryRuntime struct {
	config, guard, authState *Object
	active                   map[string]bool
	pending, problems        *Object
	running, finished        bool
	wake                     chan struct{}
	sender                   firebaseSender
	send                     func(*Object, float64) string
	now                      func() time.Time
	authContext              context.Context
	stopAuth                 context.CancelFunc
}

var pushDeliveries = map[string]*pushDeliveryRuntime{}

func newPushDeliveryRuntime(config, state, guard *Object, running bool) *pushDeliveryRuntime {
	authContext, stopAuth := context.WithCancel(context.Background())
	r := &pushDeliveryRuntime{authContext: authContext, stopAuth: stopAuth, config: obj(clone(config)), guard: obj(clone(guard)), authState: obj(clone(state.Get("auth"))), active: map[string]bool{}, pending: New(), problems: New(), wake: make(chan struct{}, 1), running: running, now: time.Now}
	if r.guard == nil {
		r.guard = New("directories", New(), "files", New())
	}
	r.guard.Ensure("directories")
	r.guard.Ensure("files")
	for _, user := range obj(state.Get("pending")).Keys() {
		r.pending.Set(user, clone(obj(state.Get("pending")).Get(user)))
	}
	r.send = func(row *Object, id float64) string {
		return r.sender.send(str(r.config.Get("firebasePath")), str(r.config.Get("credentialPath")), row, id)
	}
	return r
}

func pushRuntimeRequest(q *Object) any {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	config := obj(q.Get("config"))
	if q.Get("command") == "ready" {
		return New("value", firebaseReady(str(config.Get("credentialPath"))))
	}
	if q.Get("command") == "config" {
		value, err := firebaseConfig(str(config.Get("firebasePath")))
		if err != nil {
			return New("error", err.Error())
		}
		return New("value", New("config", value, "ready", firebaseReady(str(config.Get("credentialPath")))))
	}
	root := str(config.Get("root"))
	if root == "" || str(config.Get("defaultUser")) == "" {
		return New("error", "Notification runtime requires its application paths and default profile")
	}
	r := pushDeliveries[root]
	if r == nil || r.finished && q.Get("command") == "start" {
		r = newPushDeliveryRuntime(config, obj(q.Get("state")), obj(q.Get("guard")), q.Get("command") != "stop")
		pushDeliveries[root] = r
		go r.run()
	}
	// Observations from normal Core calls and background delivery have one owner.
	incoming := obj(q.Get("guard"))
	for _, kind := range incoming.Keys() {
		if kind != "directories" && kind != "files" {
			r.guard.Set(kind, clone(incoming.Get(kind)))
			continue
		}
		for _, path := range obj(incoming.Get(kind)).Keys() {
			known := obj(r.guard.Get(kind))
			if kind == "files" || !known.Has(path) {
				known.Set(path, obj(incoming.Get(kind)).Get(path))
			}
		}
	}
	r.observeAuth(obj(q.Get("auth")))
	if q.Get("command") == "stop" {
		r.running = false
		r.stopAuth()
	}
	if q.Get("command") == "wake" || q.Get("command") == "stop" {
		r.signal()
	}
	return New("guard", clone(r.guard), "value", New("state", New("auth", clone(r.authState), "pending", clone(r.pending)), "done", r.finished, "problems", clone(r.problems)))
}

// Opaque observations merge monotonically while the conversation mutex is held.
func (r *pushDeliveryRuntime) observeAuth(incoming *Object) {
	if r.authState == nil {
		r.authState = New()
	}
	if obj(r.authState.Get("directory")) == nil && obj(incoming.Get("directory")) != nil {
		r.authState.Set("directory", clone(incoming.Get("directory")))
	}
	for _, key := range []string{"securityKnown", "profilesKnown"} {
		if incoming.Get(key) == true {
			r.authState.Set(key, true)
		}
	}
}
func (r *pushDeliveryRuntime) signal() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}
func (r *pushDeliveryRuntime) auth(op string, fields *Object) (any, error) {
	if op == "deviceBinding" {
		// A saved paired subscription requires the original security state.
		if r.authState == nil {
			r.authState = New()
		}
		r.authState.Set("securityKnown", true)
	}
	q := New("root", r.config.Get("root"), "defaultUser", r.config.Get("defaultUser"), "state", clone(r.authState), "op", op).Merge(fields)
	socketPath := str(r.config.Get("authSocketPath"))
	if socketPath == "" {
		return nil, errors.New("Notification runtime requires the application auth owner")
	}
	// The remaining execution owner must stay responsive while Core is slow or
	// unavailable. Read-only queries can be cancelled at notification shutdown.
	autonomyMutex.Unlock()
	reply, err := auth.NewClient(socketPath).Request(r.authContext, q)
	autonomyMutex.Lock()
	if err != nil {
		return nil, err
	}
	r.observeAuth(obj(reply.Get("state")))
	if reply.Has("error") {
		return nil, errors.New(str(reply.Get("error")))
	}
	return reply.Get("result"), nil
}
func (r *pushDeliveryRuntime) query(fields *Object) (any, error) {
	a := &autonomyRequest{q: fields, guard: r.guard}
	return a.push()
}
func (r *pushDeliveryRuntime) run() {
	for {
		r.scan()
		autonomyMutex.Lock()
		if !r.running && len(r.active) == 0 {
			r.finished = true
			autonomyMutex.Unlock()
			return
		}
		autonomyMutex.Unlock()
		timer := time.NewTimer(15 * time.Second)
		select {
		case <-timer.C:
		case <-r.wake:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		}
	}
}
func (r *pushDeliveryRuntime) scan() {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	for _, user := range r.pending.Keys() {
		result := obj(r.pending.Get(user))
		if !r.active[user] {
			r.active[user] = true
			go func(user string, result *Object) { r.settle(user, result); r.finish(user) }(user, result)
		}
	}
	if !r.running || !firebaseReady(str(r.config.Get("credentialPath"))) {
		return
	}
	profiles, err := r.auth("profiles", nil)
	if !r.running {
		return
	}
	if err != nil {
		r.problems.Set("profiles", err.Error())
		return
	}
	r.problems.Del("profiles")
	for _, value := range arr(profiles) {
		user := str(obj(value).Get("id"))
		if r.active[user] {
			continue
		}
		directory := filepath.Join(str(r.config.Get("root")), "users", user)
		now := float64(r.now().UnixMilli())
		plan, err := r.query(New("command", "pending", "directory", directory, "chatDirectory", filepath.Join(directory, "chats"), "now", now))
		if err != nil {
			r.problems.Set(user, err.Error())
			continue
		}
		if num(obj(plan).Get("damaged")) > 0 {
			r.problems.Set(user, "Damaged push subscriptions were preserved and skipped")
		} else {
			r.problems.Del(user)
		}
		deliveries := arr(obj(plan).Get("deliveries"))
		if len(deliveries) > 0 {
			r.active[user] = true
			go r.deliver(user, directory, deliveries, now)
		}
	}
}
func (r *pushDeliveryRuntime) finish(user string) {
	autonomyMutex.Lock()
	delete(r.active, user)
	if !r.running {
		r.signal()
	}
	autonomyMutex.Unlock()
}
func (r *pushDeliveryRuntime) deliver(user, directory string, deliveries []any, now float64) {
	defer r.finish(user)
	for _, value := range deliveries {
		delivery := obj(value)
		expected := obj(delivery.Get("subscription"))
		for _, id := range arr(delivery.Get("messageIds")) {
			autonomyMutex.Lock()
			devices := []any{}
			var err error
			if expected.Has("deviceId") {
				var device any
				device, err = r.auth("deviceBinding", New("id", expected.Get("deviceId")))
				if device != nil {
					devices = append(devices, device)
				}
			}
			var row any
			if err == nil {
				row, err = r.query(New("command", "next", "directory", directory, "subscription", expected, "messageId", id, "userId", user, "now", now, "activeAt", float64(r.now().UnixMilli()), "devices", devices))
			}
			if err != nil && !errors.Is(err, context.Canceled) {
				r.problems.Set(user, err.Error())
			}
			autonomyMutex.Unlock()
			if err != nil {
				return
			}
			if row == nil {
				continue
			}
			code := r.send(obj(row), num(id))
			result := New("command", "settle", "directory", directory, "subscription", row, "messageId", id, "now", now)
			if code != "" {
				result.Set("code", code)
			}
			autonomyMutex.Lock()
			r.pending.Set(user, result)
			autonomyMutex.Unlock()
			r.settle(user, result)
			if code != "" {
				break
			}
		}
	}
}
func (r *pushDeliveryRuntime) settle(user string, result *Object) {
	for {
		autonomyMutex.Lock()
		_, err := r.query(result)
		if err == nil {
			r.pending.Del(user)
			r.problems.Del(user)
		} else {
			r.problems.Set(user, fmt.Sprintf("Push result retained: %v", err))
		}
		autonomyMutex.Unlock()
		if err == nil {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
}
