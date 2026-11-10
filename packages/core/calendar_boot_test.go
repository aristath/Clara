package core

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	events "github.com/aristath/go-calendar/store"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Kill the actual Core after the remote calendar accepts a write but before its
// reply can be acknowledged. The replacement must reconcile the existing pending
// payload against a complete snapshot, without another remote mutation or Node.
func TestNativeCalendarReconcilesAcceptedWriteAfterCoreProcessLossWithoutNode(t *testing.T) {
	app, home, noPrograms := t.TempDir(), t.TempDir(), t.TempDir()
	root := filepath.Join(home, ".clara")
	for _, path := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared"), filepath.Join(root, "users/user-1")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	repo, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(repo, "data"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() == "runtime.json" || entry.Name() == "calendar.json" {
			continue
		}
		if err := os.Symlink(filepath.Join(repo, "data", entry.Name()), filepath.Join(app, "data", entry.Name())); err != nil {
			t.Fatal(err)
		}
	}
	var mu sync.Mutex
	remote := map[string]any{}
	writes, snapshots := 0, 0
	accepted, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/tools" {
			_, _ = w.Write(j.Encode(j.New("tools", []any{j.New("name", "calendar_sync_snapshot", "inputSchema", j.New("type", "object")), j.New("name", "calendar_sync_write", "inputSchema", j.New("type", "object"))})))
			return
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		decoded, err := j.Decode(data)
		if err != nil {
			t.Error(err)
			return
		}
		call := obj(decoded)
		args := obj(call.Get("arguments"))
		mu.Lock()
		var result *j.Object
		writing := call.Get("name") == "calendar_sync_write"
		if writing {
			writes++
			if writes != 1 {
				t.Error("Core replacement repeated an accepted calendar write")
			}
			if args.Get("calendar_uid") != "main" || args.Get("expected_version") != nil {
				t.Error("original write contract changed", string(j.Encode(args)))
			}
			remote[args.Get("event_uid").(string)] = j.Clone(args.Get("components"))
			result = j.New("version", "accepted-v1", "components", args.Get("components"))
		} else {
			snapshots++
			items := []any{}
			for uid, components := range remote {
				items = append(items, j.New("uid", uid, "version", "accepted-v1", "components", components))
			}
			result = j.New("writable", true, "events", items)
		}
		mu.Unlock()
		if writing {
			select {
			case <-accepted:
			default:
				close(accepted)
			}
			<-release
		}
		_, _ = w.Write(j.Encode(j.New("content", []any{j.New("type", "text", "text", string(j.Encode(result)))})))
	}))
	defer peer.Close()
	defer unblock()
	config := filepath.Join(app, "data/calendar.json")
	configs := []any{j.New("name", "evolution", "transport", "http-adapter", "url", peer.URL)}
	for path, data := range map[string][]byte{
		filepath.Join(app, "data/runtime.json"): []byte(`{"server":{"hostname":"127.0.0.1","port":0,"defaultUserId":"user-1"}}`),
		config:                                  j.Encode(j.New("timeZone", "Europe/Athens", "maxRequestBytes", 268435456, "maxResponseBytes", 134217728, "pageSize", 1000, "sync", j.New("server", "evolution", "intervalMs", 60000, "calendars", []any{j.New("uid", "main", "name", "Main")}, "defaultCalendar", "main"))),
		filepath.Join(root, "shared/settings.json"): j.Encode(j.New("mcpServers", configs, "memoryContext", j.New("enabled", false))),
	} {
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	// Seed through the real event owner, releasing its writer before Core starts.
	store := events.NewEngine()
	directory := filepath.Join(root, "shared/events")
	if _, err := store.Run(events.Object{"op": "create", "directory": directory, "calendarConfig": config, "input": events.Object{"title": "Original calendar α🐾", "at": "2026-10-29T12:00", "duration": "PT1H"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Run(events.Object{"op": "close", "directory": directory}); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	start := func(name string, args ...string) (*exec.Cmd, <-chan error) {
		t.Helper()
		command := exec.Command(executable, args...)
		command.Dir = app
		for _, entry := range os.Environ() {
			if !strings.HasPrefix(entry, "HOME=") && !strings.HasPrefix(entry, "PATH=") {
				command.Env = append(command.Env, entry)
			}
		}
		command.Env = append(command.Env, "HOME="+home, "PATH="+noPrograms)
		log, err := os.Create(filepath.Join(app, name+".log"))
		if err != nil {
			t.Fatal(err)
		}
		command.Stdout, command.Stderr = log, log
		if err := command.Start(); err != nil {
			log.Close()
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- command.Wait(); log.Close(); close(done) }()
		t.Cleanup(func() {
			unblock()
			_ = command.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error(name, "did not stop")
				_ = command.Process.Kill()
				<-done
			}
			if t.Failed() {
				data, _ := os.ReadFile(filepath.Join(app, name+".log"))
				t.Log(name, string(data))
			}
		})
		return command, done
	}
	until := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				t.Fatal("native calendar did not reach expected recovery boundary")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	start("execution", "--execution-provider")
	physical := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	pool := func(op string, fields *j.Object) (any, error) {
		return CallLegacyEffect(t.Context(), physical, "", "contextProvider", "user-1", j.New("provider", "mcp-pool", "operation", op, "fields", fields))
	}
	until(func() bool { _, err := pool("acquire", j.New("id", "fixture", "configs", configs)); return err == nil })
	if _, err := pool("initial", j.New("id", "fixture")); err != nil {
		t.Fatal(err)
	}
	first, firstDone := start("first-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("calendar write was not accepted")
	}
	if _, err := pool("release", j.New("id", "fixture")); err != nil {
		t.Fatal(err)
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	unblock()
	start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	owner := &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}
	until(func() bool {
		// A successful status is retained in the existing checkpoint; no test-only
		// synchronization route or alternate calendar implementation is involved.
		value, err := CallLegacyEffect(t.Context(), physical, "", "domainObservations", "user-1", nil)
		if err != nil {
			return false
		}
		checkpoint := obj(obj(obj(value).Get("agenda")).Get("calendarSync"))
		status := obj(checkpoint.Get("status"))
		return status.Get("running") == false && j.SafeInteger(status.Get("lastSuccessAt"))
	})
	// Ask the actual replacement owner for native records, establishing that it
	// finished recovery and the original local event remains available.
	reply, err := callOwnerDomain(context.Background(), owner, j.New("domain", "agenda", "request", j.New("domain", "events", "directory", directory, "op", "snapshot")))
	if err != nil || reply.Has("error") || !strings.Contains(string(j.Encode(reply)), "Original calendar α🐾") {
		t.Fatal("replacement lost local calendar", err, string(j.Encode(reply)))
	}
	mu.Lock()
	defer mu.Unlock()
	if writes != 1 || snapshots < 2 || len(remote) != 1 {
		t.Fatal("accepted calendar was lost or repeated", writes, snapshots, len(remote))
	}
	var links int
	if err := filepath.WalkDir(filepath.Join(root, "shared/calendar-sync"), func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".json") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		value, err := j.Decode(data)
		if err != nil {
			return err
		}
		if link := obj(value); link.Get("uid") != nil {
			links++
			if obj(link.Get("link")).Get("pending") != nil {
				t.Error("confirmed remote write remains pending", string(data))
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if links != 1 {
		t.Fatal("original link did not survive recovery", links)
	}
}
