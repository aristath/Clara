package conversations

import (
	"context"

	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	auth "github.com/aristath/go-auth"
	j "github.com/aristath/go-storage/jsonvalue"
)

func testPushRuntime() *pushDeliveryRuntime {
	return &pushDeliveryRuntime{authContext: context.Background(), guard: New("directories", New(), "files", New()), active: map[string]bool{}, pending: New(), problems: New(), wake: make(chan struct{}, 1), now: time.Now}
}
func pushRows(t *testing.T, path string) []any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	value, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return arr(value)
}
func pushFixture(t *testing.T, rows []any) (*pushDeliveryRuntime, string, []any) {
	t.Helper()
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "push.json"), Encode(rows), 0600); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	c.ok("notification", New("command", "post", "directory", filepath.Join(directory, "chats"), "message", "One", "key", "one", "now", 1000))
	r := testPushRuntime()
	plan, err := r.query(New("command", "pending", "directory", directory, "chatDirectory", filepath.Join(directory, "chats"), "now", 1000))
	if err != nil {
		t.Fatal(err)
	}
	return r, directory, arr(obj(plan).Get("deliveries"))
}
func pushRow(id string) *Object {
	return New("id", id, "fid", id+"_firebase_fixture", "platform", "web", "binding", "fixture-session", "afterId", 0, "failures", 0, "retryAt", 0)
}

func TestNativeDeliveryAfterNotificationsConversationRecreated(t *testing.T) {
	r, directory, plan := pushFixture(t, []any{pushRow("endpoint")})
	history := filepath.Join(directory, "chats")
	c := autonomyClient{t: t, guard: r.guard}
	sent := []float64{}
	var fresh float64
	r.send = func(_ *Object, id float64) string {
		sent = append(sent, id)
		if len(sent) == 1 {
			row, err := Read(history, notificationsID)
			if err != nil {
				t.Fatal(err)
			}
			c.ok("mutation", New("command", "delete", "directory", history, "sessionId", notificationsID, "observed", row.Get("fingerprint"), "now", 2000))
			posted := obj(c.ok("notification", New("command", "post", "directory", history, "message", "A new notification", "key", "fresh", "now", 3000)))
			fresh = num(posted.Get("messageId"))
			r.guard = c.guard
		}
		return ""
	}
	r.deliver("user-1", directory, plan, 1000)
	if fresh <= sent[0] {
		t.Fatal("recreated channel reused an earlier notification identity")
	}
	pending, err := r.query(New("command", "pending", "directory", directory, "chatDirectory", history, "now", 4000))
	if err != nil {
		t.Fatal(err)
	}
	r.deliver("user-1", directory, arr(obj(pending).Get("deliveries")), 4000)
	if len(sent) != 2 || sent[1] != fresh || num(obj(pushRows(t, filepath.Join(directory, "push.json"))[0]).Get("afterId")) != fresh {
		t.Fatal("settling the old in-flight send suppressed the new notification")
	}
}

func TestNativeDeliveryRetainsAcceptedResultThroughRepair(t *testing.T) {
	for _, code := range []string{"", "messaging/server-unavailable"} {
		t.Run(code, func(t *testing.T) {
			r, directory, plan := pushFixture(t, []any{pushRow("endpoint")})
			path := filepath.Join(directory, "push.json")
			calls := 0
			r.send = func(row *Object, id float64) string {
				calls++
				if err := os.Rename(path, path+".retained"); err != nil {
					t.Error(err)
				}
				return code
			}
			done := make(chan struct{})
			go func() { r.deliver("user-1", directory, plan, 1000); close(done) }()
			deadline := time.Now().Add(5 * time.Second)
			for {
				autonomyMutex.Lock()
				pending := len(r.pending.Keys()) > 0
				autonomyMutex.Unlock()
				if pending {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("provider result not retained")
				}
				time.Sleep(time.Millisecond)
			}
			if err := os.Rename(path+".retained", path); err != nil {
				t.Fatal(err)
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("repair did not complete")
			}
			row := obj(pushRows(t, path)[0])
			if calls != 1 {
				t.Fatal("provider was repeated")
			}
			if code == "" && num(row.Get("afterId")) != 1 {
				t.Fatalf("success lost: %s", Encode(row))
			}
			if code != "" && (num(row.Get("failures")) != 1 || num(row.Get("retryAt")) != 16000) {
				t.Fatalf("failure lost: %s", Encode(row))
			}
		})
	}
}
func TestNativeDeliveryDoesNotResurrectRemovedOrReplaceRenewedSubscription(t *testing.T) {
	for _, kind := range []string{"removed", "renewed", "damaged", "invalid"} {
		t.Run(kind, func(t *testing.T) {
			r, directory, plan := pushFixture(t, []any{pushRow("endpoint"), pushRow("healthy")})
			path := filepath.Join(directory, "push.json")
			calls := 0
			r.send = func(row *Object, id float64) string {
				calls++
				if calls != 1 {
					return ""
				}
				switch kind {
				case "removed":
					os.WriteFile(path, Encode([]any{pushRow("healthy")}), 0600)
				case "renewed":
					os.WriteFile(path, Encode([]any{pushRow("endpoint").Merge(New("extra", "retained")), pushRow("healthy")}), 0600)
				case "damaged":
					os.WriteFile(path, Encode([]any{pushRow("endpoint").Merge(New("afterId", nil)), pushRow("healthy")}), 0600)
					go func() {
						time.Sleep(30 * time.Millisecond)
						os.WriteFile(path, Encode([]any{pushRow("endpoint"), pushRow("healthy")}), 0600)
					}()
				case "invalid":
					return "messaging/registration-token-not-registered"
				}
				return ""
			}
			r.deliver("user-1", directory, plan, 1000)
			rows := pushRows(t, path)
			if kind == "removed" || kind == "invalid" {
				if len(rows) != 1 || obj(rows[0]).Get("id") != "healthy" {
					t.Fatalf("bad removal: %s", Encode(rows))
				}
			}
			for _, value := range rows {
				if num(obj(value).Get("afterId")) != 1 {
					t.Fatalf("missing accepted output: %s", Encode(rows))
				}
			}
			if kind == "renewed" && obj(rows[0]).Get("extra") != "retained" {
				t.Fatal("renewal metadata lost")
			}
		})
	}
}

func TestNativeDeliveryKeepsHealthyProfilesWorkingDuringRepair(t *testing.T) {
	r, blocked, plan := pushFixture(t, []any{pushRow("blocked")})
	other, healthy, healthyPlan := pushFixture(t, []any{pushRow("healthy")})
	obj(r.guard.Get("directories")).Merge(obj(other.guard.Get("directories")))
	obj(r.guard.Get("files")).Merge(obj(other.guard.Get("files")))
	blockedSent := make(chan struct{})
	var calls atomic.Int32
	path := filepath.Join(blocked, "push.json")
	r.send = func(row *Object, id float64) string {
		calls.Add(1)
		if row.Get("id") == "blocked" {
			os.Rename(path, path+".retained")
			close(blockedSent)
		}
		return ""
	}
	blockedDone, healthyDone := make(chan struct{}), make(chan struct{})
	go func() { r.deliver("blocked", blocked, plan, 1000); close(blockedDone) }()
	go func() { r.deliver("healthy", healthy, healthyPlan, 1000); close(healthyDone) }()
	select {
	case <-healthyDone:
	case <-time.After(5 * time.Second):
		t.Fatal("healthy profile blocked")
	}
	if num(obj(pushRows(t, filepath.Join(healthy, "push.json"))[0]).Get("afterId")) != 1 {
		t.Fatal("healthy result not published")
	}
	select {
	case <-blockedDone:
		t.Fatal("blocked result discarded")
	default:
	}
	select {
	case <-blockedSent:
	case <-time.After(5 * time.Second):
		t.Fatal("blocked provider did not start")
	}
	if err := os.Rename(path+".retained", path); err != nil {
		t.Fatal(err)
	}
	select {
	case <-blockedDone:
	case <-time.After(5 * time.Second):
		t.Fatal("blocked result not recovered")
	}
	if calls.Load() != 2 {
		t.Fatal("accepted provider calls repeated")
	}
}

func TestNativeDeliveryPreservesDamagedRowsAndNormalizesNumericStrings(t *testing.T) {
	damaged := New("id", "damaged", "afterId", nil)
	healthy := pushRow("healthy").Merge(New("afterId", "0", "failures", "0", "retryAt", "0", "extra", "retained"))
	r, directory, plan := pushFixture(t, []any{damaged, healthy})
	calls := 0
	r.send = func(row *Object, id float64) string { calls++; return "" }
	r.deliver("user-1", directory, plan, 1000)
	rows := pushRows(t, filepath.Join(directory, "push.json"))
	if calls != 1 || !j.DeepEqual(rows[0], damaged) || !j.DeepEqual(rows[1], pushRow("healthy").Merge(New("afterId", 1, "extra", "retained"))) {
		t.Fatalf("damaged record isolation: %s", Encode(rows))
	}
}
func TestPushSettlementPreservesAnEmptyProviderError(t *testing.T) {
	r, directory, plan := pushFixture(t, []any{pushRow("endpoint")})
	row := obj(arr(plan)[0]).Get("subscription")
	_, err := r.query(New("command", "settle", "directory", directory, "subscription", row, "messageId", 1, "code", "", "now", 1000))
	if err != nil {
		t.Fatal(err)
	}
	saved := obj(pushRows(t, filepath.Join(directory, "push.json"))[0])
	if saved.Get("lastError") != "" || num(saved.Get("afterId")) != 0 || num(saved.Get("retryAt")) != 16000 {
		t.Fatalf("empty error was acknowledged: %s", Encode(saved))
	}
}

func TestNativeDeliveryChecksLiveAndroidBindingAndPreservesMissingSecurity(t *testing.T) {
	for _, kind := range []string{"valid", "revoked", "rotated", "missing"} {
		t.Run(kind, func(t *testing.T) {
			config, paths := pushWorkerFixture(t, "user-1")
			root := str(config.Get("root"))
			authCall := func(op string, fields *Object) any {
				reply := auth.Run(New("root", root, "defaultUser", "user-1", "op", op, "now", 1000).Merge(fields))
				if reply.Has("error") {
					t.Fatal(reply.Get("error"))
				}
				if reply.Has("plan") {
					reply = auth.Run(New("root", root, "defaultUser", "user-1", "op", "publish", "state", reply.Get("state"), "plan", reply.Get("plan"), "now", 1000))
					if reply.Has("error") {
						t.Fatal(reply.Get("error"))
					}
				}
				return reply.Get("result")
			}
			id := authCall("registerDevice", New("pubkey", "fixture-phone-key", "label", "Phone", "user", "user-1"))
			binding := obj(authCall("deviceBinding", New("id", id)))
			row := pushRow("user-1").Merge(New("platform", "android", "deviceId", id, "binding", binding.Get("binding")))
			if err := os.WriteFile(paths["user-1"], Encode([]any{row}), 0600); err != nil {
				t.Fatal(err)
			}
			c := autonomyClient{t: t}
			c.ok("notification", New("command", "post", "directory", filepath.Join(root, "users", "user-1", "chats"), "message", "Two", "key", "two", "now", 1001))
			r := testPushRuntime()
			r.config = config
			r.authenticate = func(ctx context.Context, op string, fields *Object) (*Object, error) {
				return auth.NewClient(str(config.Get("authSocketPath"))).Request(ctx, fields.Copy().Merge(New("op", op)))
			}
			value, err := r.query(New("command", "pending", "directory", filepath.Dir(paths["user-1"]), "chatDirectory", filepath.Join(root, "users", "user-1", "chats"), "now", 1001))
			if err != nil {
				t.Fatal(err)
			}
			if kind == "missing" {
				for _, name := range []string{"auth.json", "paired-devices.json", "security.initialized"} {
					if err := os.Remove(filepath.Join(root, "shared", name)); err != nil {
						t.Fatal(err)
					}
				}
			}
			calls := 0
			r.send = func(_ *Object, _ float64) string {
				calls++
				if calls == 1 {
					switch kind {
					case "revoked":
						authCall("revokeDevice", New("id", id))
					case "rotated":
						authCall("repairDevice", New("pubkey", "fixture-phone-key", "label", "Phone", "user", "user-1"))
					}
				}
				return ""
			}
			r.deliver("user-1", filepath.Dir(paths["user-1"]), arr(obj(value).Get("deliveries")), 1001)
			rows := pushRows(t, paths["user-1"])
			switch kind {
			case "valid":
				if calls != 2 || num(obj(rows[0]).Get("afterId")) != 2 {
					t.Fatal("valid paired delivery changed")
				}
			case "revoked", "rotated":
				if calls != 1 || len(rows) != 0 {
					t.Fatal("stale Android binding delivered another message")
				}
			case "missing":
				if calls != 0 || len(rows) != 1 || num(obj(rows[0]).Get("afterId")) != 0 {
					t.Fatal("missing security discarded subscription")
				}
				for _, name := range []string{"auth.json", "paired-devices.json", "security.initialized"} {
					if _, err := os.Stat(filepath.Join(root, "shared", name)); !os.IsNotExist(err) {
						t.Fatal("security state was initialized during delivery", name)
					}
				}
			}
		})
	}
}
