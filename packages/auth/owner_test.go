package auth

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func ownerValue(t *testing.T, o *Owner, op string, fields *j.Object) any {
	t.Helper()
	reply := o.Call(op, fields)
	if reply.Has("error") {
		t.Fatalf("%s: %v", op, reply.Get("error"))
	}
	return reply.Get("result")
}
func TestOwnerKeepsGrantsAcrossCallsAndConsumesOnce(t *testing.T) {
	o := NewOwner(t.TempDir(), "user-1")
	defer o.Close()
	issued := object(ownerValue(t, o, "mobile", j.New("command", "issue", "input", j.New("userId", "user-1"), "at", 1000)))
	grant := object(issued.Get("value"))
	fields := j.New("command", "consume", "input", j.New("token", grant.Get("token")), "at", 1001)
	if got := object(ownerValue(t, o, "mobile", fields)).Get("value"); got != "user-1" {
		t.Fatal("grant lost between native calls", got)
	}
	if got := object(ownerValue(t, o, "mobile", fields)).Get("value"); got != nil {
		t.Fatal("consumed grant replayed", got)
	}
	restarted := NewOwner(o.root, "user-1")
	defer restarted.Close()
	if got := object(ownerValue(t, restarted, "mobile", j.New("command", "count", "at", 1002))).Get("value"); number(got) != 0 {
		t.Fatal("owner restart retained temporary grants", got)
	}
}
func TestOwnerSerializesConcurrentPreparedWrites(t *testing.T) {
	o := NewOwner(t.TempDir(), "user-1")
	defer o.Close()
	var wg sync.WaitGroup
	ids := make(chan any, 20)
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			reply := o.Call("registerDevice", j.New("pubkey", fmt.Sprintf("key-%d", i), "label", "Phone", "user", "user-1"))
			if reply.Has("error") {
				t.Error(reply.Get("error"))
				return
			}
			ids <- reply.Get("result")
		}(i)
	}
	wg.Wait()
	close(ids)
	seen := map[any]bool{}
	for id := range ids {
		if seen[id] {
			t.Fatal("ID allocated twice", id)
		}
		seen[id] = true
	}
	if len(seen) != 20 {
		t.Fatal("lost concurrent publication", len(seen))
	}
	devices := ownerValue(t, o, "listDevices", j.New()).([]any)
	if len(devices) != 20 {
		t.Fatal("concurrent prepared records overwrote each other", len(devices))
	}
}
func TestOwnerAutomaticallyRepairsPendingPublicationWithoutRepeatingAllocation(t *testing.T) {
	root := t.TempDir()
	o := NewOwner(root, "user-1")
	defer o.Close()
	ownerValue(t, o, "registerDevice", j.New("pubkey", "first", "label", "Phone", "user", "user-1"))
	shared := filepath.Join(root, "shared")
	if err := os.Chmod(shared, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(shared, 0700)
	reply := o.Call("registerDevice", j.New("pubkey", "second", "label", "Phone", "user", "user-1"))
	if !reply.Has("error") {
		t.Fatal("controlled publication unexpectedly succeeded; test needs an unprivileged user")
	}
	// Other record reads remain usable while publication is retained.
	ownerValue(t, o, "profiles", j.New())
	if err := os.Chmod(shared, 0700); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		value := ownerValue(t, o, "listDevices", j.New()).([]any)
		if len(value) == 2 {
			if object(value[1]).Get("id") != float64(2) {
				t.Fatal("retry repeated allocation", value)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("retained publication did not recover", value)
		}
		time.Sleep(10 * time.Millisecond)
	}
	third := ownerValue(t, o, "registerDevice", j.New("pubkey", "third", "label", "Phone", "user", "user-1"))
	if third != float64(3) {
		t.Fatal("allocation high-water changed after repair", third)
	}
}
func TestOwnerRetainsDirectoryIdentityAndDoesNotBootstrapReplacement(t *testing.T) {
	root := t.TempDir()
	o := NewOwner(root, "user-1")
	defer o.Close()
	ownerValue(t, o, "secret", j.New())
	observed := o.Observe(nil)
	shared := filepath.Join(root, "shared")
	original := shared + "-original"
	if err := os.Rename(shared, original); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(shared, 0700); err != nil {
		t.Fatal(err)
	}
	reply := o.Call("profiles", j.New())
	if !reply.Has("error") {
		t.Fatal("replacement directory accepted")
	}
	if !j.DeepEqual(reply.Get("state"), observed) {
		t.Fatal("failed snapshot replaced the consumer's original guard", reply.Get("state"))
	}
	reconnected := NewOwner(root, "user-1")
	defer reconnected.Close()
	if next := reconnected.Call("secret", j.New("state", reply.Get("state"))); !next.Has("error") {
		t.Fatal("consumer reconnect bootstrapped the replacement directory")
	}
	entries, err := os.ReadDir(shared)
	if err != nil || len(entries) != 0 {
		t.Fatal("replacement directory bootstrapped", entries, err)
	}
	if err := os.Remove(shared); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(original, shared); err != nil {
		t.Fatal(err)
	}
	ownerValue(t, o, "profiles", j.New())
}
