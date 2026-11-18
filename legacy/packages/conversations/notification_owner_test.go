package conversations

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	auth "github.com/aristath/go-auth"
)

func TestNotificationOwnerQuiescesBeforeAnotherSendAndResumesExplicitly(t *testing.T) {
	config, paths := pushWorkerFixture(t, "user-1")
	c := autonomyClient{t: t}
	c.ok("notification", New("command", "post", "directory", filepath.Join(filepath.Dir(paths["user-1"]), "chats"), "message", "Two", "key", "two", "now", 1001))
	security := auth.NewOwner(str(config.Get("root")), "user-1")
	defer security.Close()
	authenticate := func(_ context.Context, op string, q *Object) (*Object, error) { return security.Call(op, q), nil }
	var owner Owner
	r := newPushDeliveryRuntime(config, nil, nil, true)
	r.ownerMu, r.authenticate = &owner.mu, authenticate
	entered, release := make(chan struct{}), make(chan struct{})
	var sends atomic.Int32
	r.send = func(_ *Object, _ float64) string {
		if sends.Add(1) == 1 {
			close(entered)
			<-release
		}
		return ""
	}
	owner.push = r
	go r.run()
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("sender never started")
	}
	stopped := owner.StopNotifications()
	select {
	case <-stopped:
		t.Fatal("stopped before accepted effect could settle")
	default:
	}
	close(release)
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("accepted result did not settle")
	}
	if sends.Load() != 1 || num(obj(pushRows(t, paths["user-1"])[0]).Get("afterId")) != 1 {
		t.Fatal("shutdown sent new work or lost accepted result")
	}
	checkpoint := owner.Checkpoint()
	if obj(checkpoint.Get("push")).Get("running") != false || len(obj(obj(checkpoint.Get("push")).Get("pending")).Keys()) != 0 {
		t.Fatal("quiescent checkpoint lost settlement")
	}
	owner.NotificationRuntime(config, "resume", authenticate)
	if owner.push != r || owner.push.running {
		t.Fatal("supervisor restarted a stopped sender")
	}
	owner.NotificationRuntime(config, "start", authenticate)
	if owner.push == r {
		t.Fatal("explicit start did not resume completed sender")
	}
	select {
	case <-owner.StopNotifications():
	case <-time.After(10 * time.Second):
		t.Fatal("resumed sender could not stop")
	}
}

func TestNotificationOwnerPreservesRegistryObservationsAcrossReplacement(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "push.json")
	if err := os.WriteFile(path, Encode([]any{pushRow("endpoint")}), 0600); err != nil {
		t.Fatal(err)
	}
	request := New("op", "autonomy", "action", "notification", "command", "subscriptions", "directory", directory)
	var owner Owner
	reply := owner.Call(request, nil)
	if obj(reply.Get("value")).Has("error") {
		t.Fatal(reply)
	}
	checkpoint := owner.Checkpoint()
	if err := os.Rename(path, path+".retained"); err != nil {
		t.Fatal(err)
	}
	var replacement Owner
	replacement.Observe(checkpoint)
	reply = replacement.Call(request, nil)
	if obj(reply.Get("value")).Get("storage") != true {
		t.Fatal("missing known registry became empty", string(Encode(reply)))
	}
	if err := os.Rename(path+".retained", path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory, directory+".retained"); err != nil {
		t.Fatal(err)
	}
	reply = replacement.Call(request, nil)
	if obj(reply.Get("value")).Get("storage") != true {
		t.Fatal("missing known directory became empty")
	}
	if err := os.Rename(directory+".retained", directory); err != nil {
		t.Fatal(err)
	}
	reply = replacement.Call(request, nil)
	if len(arr(obj(reply.Get("value")).Get("value"))) != 1 {
		t.Fatal("restored registry did not recover", string(Encode(reply)))
	}
}

func TestNotificationOwnerReplaysRegistrationSettlementAndRemoval(t *testing.T) {
	for _, phase := range []string{"before", "after"} {
		t.Run(phase, func(t *testing.T) {
			directory := t.TempDir()
			owner := &Owner{}
			call := func(fields *Object) any {
				t.Helper()
				reply := owner.Call(fields.Copy().Merge(New("op", "autonomy", "action", "notification")), nil)
				if reply.Has("error") || obj(reply.Get("value")).Has("error") {
					t.Fatal(string(Encode(reply)))
				}
				return obj(reply.Get("value")).Get("value")
			}
			replay := func(fields *Object) any {
				t.Helper()
				if phase == "after" {
					call(fields)
				}
				replacement := &Owner{}
				replacement.Observe(owner.Checkpoint())
				owner = replacement
				return call(fields)
			}
			input := New("id", "fixture_installation_1234", "fid", "fixture_firebase_installation", "platform", "web", "userId", "one")
			registered := obj(replay(New("command", "register", "directory", directory, "input", input, "userId", "one", "cookie", "one.1800000000000.fixture", "profiles", []any{directory}, "chatDirectory", filepath.Join(directory, "chats"))))
			if len(pushRows(t, filepath.Join(directory, "push.json"))) != 1 {
				t.Fatal("registration replay duplicated a subscription")
			}
			message := obj(call(New("command", "post", "directory", filepath.Join(directory, "chats"), "message", "Pending", "key", "notice", "now", 1000)))
			settlement := New("command", "settle", "directory", directory, "subscription", registered, "messageId", message.Get("messageId"), "code", "messaging/server-unavailable", "now", 1000)
			replay(settlement)
			call(settlement)
			row := obj(pushRows(t, filepath.Join(directory, "push.json"))[0])
			if num(row.Get("failures")) != 1 || num(row.Get("retryAt")) != 16000 || num(row.Get("afterId")) != 0 {
				t.Fatal("failure settlement replay changed retry", string(Encode(row)))
			}
			replay(New("command", "remove", "directory", directory, "id", input.Get("id"), "binding", registered.Get("binding")))
			if len(pushRows(t, filepath.Join(directory, "push.json"))) != 0 {
				t.Fatal("unsubscribe replay resurrected a subscription")
			}
		})
	}
}

func TestNotificationStopBeforeRestoreSettlesWithoutStartingDelivery(t *testing.T) {
	r, directory, plan := pushFixture(t, []any{pushRow("user-1")})
	row := obj(plan[0]).Get("subscription")
	result := New("command", "settle", "directory", directory, "subscription", row, "messageId", 1, "now", 1000)
	var owner Owner
	owner.StopNotifications()
	owner.Observe(New("guard", r.guard, "push", New("running", true, "pending", New("user-1", result))))
	owner.NotificationRuntime(New("root", directory, "defaultUser", "user-1", "credentialPath", filepath.Join(directory, "missing")), "resume", nil)
	select {
	case <-owner.StopNotifications():
	case <-time.After(10 * time.Second):
		t.Fatal("restored settlement did not finish")
	}
	if num(obj(pushRows(t, filepath.Join(directory, "push.json"))[0]).Get("afterId")) != 1 {
		t.Fatal("stop lost the restored accepted outcome")
	}
	if obj(owner.Checkpoint().Get("push")).Get("running") != false {
		t.Fatal("restored checkpoint overrode quiescence")
	}
}

func TestNotificationGoReplacementResumesButHostStopRemainsStopped(t *testing.T) {
	for _, stopHost := range []bool{false, true} {
		t.Run(map[bool]string{false: "Go replacement", true: "host stopped"}[stopHost], func(t *testing.T) {
			root := t.TempDir()
			config := New("root", root, "defaultUser", "user-1", "credentialPath", filepath.Join(root, "missing"))
			var original Owner
			original.NotificationRuntime(config, "start", nil)
			if stopHost {
				original.StopNotifications()
			}
			select {
			case <-original.CloseNotifications():
			case <-time.After(10 * time.Second):
				t.Fatal("original sender did not quiesce")
			}
			checkpoint := original.Checkpoint()
			if obj(checkpoint.Get("push")).Get("running") != !stopHost {
				t.Fatal("Go close changed requested sender lifetime", string(Encode(checkpoint)))
			}
			var replacement Owner
			replacement.Observe(checkpoint)
			replacement.NotificationRuntime(config, "resume", nil)
			replacement.mu.Lock()
			running := replacement.push.running
			replacement.mu.Unlock()
			if running == stopHost {
				t.Fatal("replacement did not preserve requested lifetime")
			}
			select {
			case <-replacement.StopNotifications():
			case <-time.After(10 * time.Second):
				t.Fatal("replacement sender did not quiesce")
			}
		})
	}
}
