package core

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/aristath/Clara/packages/core/domains"
	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAudioPublicationPreservesDeletionAcrossTheRealApplicationTransport(t *testing.T) {
	path := filepath.Join(t.TempDir(), "owner.sock")
	listener, err := ListenOwnerSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	owner := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/_clara/domains" {
			t.Error("audio publication used the wrong owner endpoint", r.Method, r.URL.Path)
		}
		authJSON(w, 200, j.New("value", j.New("error", "Original publication was deleted", "code", "MEDIA_PUBLICATION_DELETED")))
	}))
	owner.Listener.Close()
	owner.Listener = listener
	owner.Start()
	defer owner.Close()
	endpoint := &url.URL{Scheme: "unix", Path: path}
	_, err = CallExecutionApplication(t.Context(), endpoint, "audioPublication", "user-1", j.New("id", "original-capture", "path", "original.wav"))
	if !errors.Is(err, media.ErrPublicationDeleted) {
		t.Fatal("deleted capture would be republished or retried forever", err)
	}
}

func TestNativeCodecCancellationKeepsTheOriginalLateResponse(t *testing.T) {
	entered, firstCancel, cancelled, returned := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	var actions, controls atomic.Int32
	var admitted atomic.Bool
	var firstOnce, returnedOnce sync.Once
	socketPath := filepath.Join(t.TempDir(), "codec.sock")
	listener, err := ListenOwnerSocket(socketPath)
	if err != nil {
		t.Fatal(err)
	}
	owner := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var data bytes.Buffer
		_, _ = data.ReadFrom(r.Body)
		value, err := j.Decode(data.Bytes())
		if err != nil {
			t.Error(err)
			return
		}
		q := obj(value)
		args := q
		if q.Get("user") != "user-1" || args.Get("physicalId") != "original-leaf" {
			t.Error("leaf control identity changed", string(j.Encode(q)))
		}
		switch q.Get("command") {
		case "start":
			actions.Add(1)
			close(entered)
			<-firstCancel
			admitted.Store(true)
			<-returned
			if r.Context().Err() != nil {
				t.Error("cancellation discarded the original response connection")
			}
			authJSON(w, 200, j.New("value", j.New("value", j.New("accepted", "late α🐾"))))
		case "cancel":
			if q.Get("shutdown") != true {
				t.Error("shutdown reason was not preserved")
			}
			if controls.Add(1) == 1 {
				authJSON(w, 200, j.New("value", j.New("result", false)))
				firstOnce.Do(func() { close(firstCancel) })
				return
			}
			if !admitted.Load() {
				t.Error("controller retry overtook original admission")
			}
			authJSON(w, 200, j.New("value", j.New("result", true)))
			close(cancelled)
		default:
			t.Error("unexpected leaf action", q.Get("action"))
		}
	}))
	owner.Listener.Close()
	owner.Listener = listener
	owner.Start()
	defer owner.Close()
	defer func() { firstOnce.Do(func() { close(firstCancel) }); returnedOnce.Do(func() { close(returned) }) }()
	endpoint := &url.URL{Scheme: "unix", Path: socketPath}
	ctx, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	type outcome struct {
		value any
		err   error
	}
	completed := make(chan outcome, 1)
	go func() {
		value, err := callMediaCodec(ctx, endpoint, "user-1", j.New("physicalId", "original-leaf"))
		completed <- outcome{value, err}
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("leaf was not admitted")
	}
	cancel(conversations.ErrJobShutdown)
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("cancel-before-admission did not recover")
	}
	select {
	case <-completed:
		t.Fatal("late leaf result was discarded on cancellation")
	default:
	}
	returnedOnce.Do(func() { close(returned) })
	select {
	case result := <-completed:
		if result.err != nil || obj(obj(result.value).Get("value")).Get("accepted") != "late α🐾" || actions.Load() != 1 || controls.Load() != 2 {
			t.Fatal("late acceptance was lost or replayed", result.err, string(j.Encode(result.value)), actions.Load(), controls.Load())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("original late response did not arrive")
	}
}

func TestExecutionProviderRejectsPublicTransport(t *testing.T) {
	provider := domains.NewExecutionProvider(t.TempDir(), nil)
	t.Cleanup(func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	request := httptest.NewRequest("POST", "/_clara/effects", strings.NewReader(`{"action":"jobProvider","userId":"user-1","args":{"command":"list"}}`))
	request.Header.Set(ProxyOwnerHeader, "1")
	request.Header.Set(ProxyTokenHeader, "a-service-token-is-not-a-Unix-peer")
	response := httptest.NewRecorder()
	ExecutionHandler(provider).ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatal("TCP caller acquired physical-owner access", response.Code, response.Body.String())
	}
	request = httptest.NewRequest("GET", "/_clara/terminal", nil)
	request.Header.Set(ProxyOwnerHeader, "1")
	request.Header.Set(ProxyTokenHeader, "a-service-token-is-not-a-Unix-peer")
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "websocket")
	response = httptest.NewRecorder()
	ExecutionHandler(provider).ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatal("TCP caller opened a private terminal", response.Code)
	}
}

func TestExecutionProviderProcessDrainsAcceptedWorkAndReceiptsWithoutNode(t *testing.T) {
	app, home := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/runtime.json"), []byte(`{"server":{"hostname":"127.0.0.1","port":0,"defaultUserId":"user-1"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command(executable, "--execution-provider")
	command.Dir = app
	// Test isolation: this child gets a disposable home and no Node executable.
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "HOME=") && !strings.HasPrefix(entry, "PATH=") {
			command.Env = append(command.Env, entry)
		}
	}
	command.Env = append(command.Env, "HOME="+home, "PATH="+t.TempDir())
	var diagnostic bytes.Buffer
	command.Stdout, command.Stderr = &diagnostic, &diagnostic
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() { finished <- command.Wait() }()
	defer func() {
		_ = command.Process.Kill()
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Error("native execution test child failed to exit")
		}
	}()
	endpoint := &url.URL{Scheme: "unix", Path: filepath.Join(home, ".clara", ExecutionSocketName)}
	query := func(user string, args *j.Object) (*j.Object, error) {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		value, err := CallOwnerEffect(ctx, endpoint, "", "jobProvider", user, args)
		reply, _ := value.(*j.Object)
		return reply, err
	}
	until := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				t.Fatal("native owner did not reach the required boundary")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	var inventory *j.Object
	until(func() bool {
		inventory, err = query("user-1", j.New("command", "list"))
		return err == nil
	})
	host := inventory.Get("host")
	if host == nil || host == "" {
		t.Fatal("physical owner has no lifetime identity", string(j.Encode(inventory)))
	}
	marker, gate := filepath.Join(app, "accepted"), filepath.Join(app, "continue")
	input := j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", "user-1")), "effect",
		j.New("kind", "playbook-process", "request", j.New("file", "/bin/sh", "args", []any{"-c", `printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done; printf 'accepted α🐾'`, "--", marker, gate})))
	start := j.New("command", "start", "id", "original", "host", host, "input", input)
	first, err := query("user-1", start)
	if err != nil || first.Get("status") != "running" {
		t.Fatal("physical invocation did not register before dispatch", err, string(j.Encode(first)))
	}
	until(func() bool { data, _ := os.ReadFile(marker); return string(data) == "x" })
	// Each observation opens and closes its own private connection. The accepted
	// shell remains owned by the native role after its admitting observer leaves.
	other, err := query("user-2", j.New("command", "status", "id", "original", "host", host))
	if err != nil || other.Get("status") != "missing" {
		t.Fatal("physical invocation crossed profile boundaries", err, string(j.Encode(other)))
	}
	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	until(func() bool {
		inventory, err = query("user-1", j.New("command", "list"))
		return err == nil && inventory.Get("stopping") == true
	})
	rejected := start.Copy()
	rejected.Set("id", "new-after-stop")
	if _, err := query("user-1", rejected); err == nil {
		t.Fatal("draining owner admitted new work")
	}
	if err := os.WriteFile(gate, []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	var accepted *j.Object
	until(func() bool {
		accepted, err = query("user-1", j.New("command", "status", "id", "original", "host", host))
		return err == nil && accepted.Get("status") == "done"
	})
	result, _ := accepted.Get("value").(*j.Object)
	if result.Get("stdout") != "accepted α🐾" || result.Get("exitCode") != float64(0) || accepted.Has("failure") {
		t.Fatal("shutdown lost or cancelled an accepted result", string(j.Encode(accepted)))
	}
	if replaced, err := query("user-1", j.New("command", "list", "host", "another-lifetime")); err != nil || replaced.Get("status") != "replaced" || replaced.Get("host") != host {
		t.Fatal("provider echoed an unverified lifetime", err, string(j.Encode(replaced)))
	}
	again, err := query("user-1", start)
	if err != nil || !j.DeepEqual(again, accepted) {
		t.Fatal("new observer did not receive the original receipt", err, string(j.Encode(again)))
	}
	if _, err := query("user-1", j.New("command", "ack", "id", "original", "host", host, "receipt", "wrong")); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		finished <- err
		t.Fatal("owner stopped with an unacknowledged receipt", err)
	default:
	}
	if settled, err := query("user-1", j.New("command", "ack", "id", "original", "host", host, "receipt", accepted.Get("receipt"))); err != nil || settled.Get("status") != "missing" {
		t.Fatal("accepted receipt did not settle", err, string(j.Encode(settled)))
	}
	select {
	case err := <-finished:
		finished <- err
		if err != nil {
			t.Fatal("native owner did not drain cleanly", err, diagnostic.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native owner failed to stop after its original receipt settled")
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "x" {
		t.Fatal("observer replacement repeated an accepted physical action", string(data), err)
	}
	if _, err := os.Stat(endpoint.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("native owner left its private socket behind", err)
	}
}
