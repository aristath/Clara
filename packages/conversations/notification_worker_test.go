package conversations

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	auth "github.com/aristath/go-auth"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// A real native worker with a controlled provider, used to kill the process while
// successful sends await local publication. No production test protocol is added.
func TestPushNativeWorker(t *testing.T) {
	if len(os.Args) < 3 || os.Args[len(os.Args)-2] != "--push-provider" {
		t.Skip("subprocess entry")
	}
	provider := os.Args[len(os.Args)-1]
	var owner Owner
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		input := append([]byte{}, scanner.Bytes()...)
		value, err := Decode(input)
		if err != nil {
			t.Fatal(err)
		}
		q := obj(value)
		config := obj(q.Get("config"))
		state := obj(q.Get("state"))
		if state == nil {
			state = New()
		}
		if q.Get("auth") != nil {
			state.Set("auth", q.Get("auth"))
		}
		owner.Observe(New("guard", q.Get("guard"), "push", state))
		if request := obj(q.Get("conversation")); request != nil {
			reply := owner.Call(request, nil)
			if reply.Has("error") || obj(reply.Get("value")).Has("error") {
				t.Fatal("native conversation call", string(Encode(reply)))
			}
		}
		authenticate := func(ctx context.Context, op string, fields *Object) (*Object, error) {
			return auth.NewClient(str(config.Get("authSocketPath"))).Request(ctx, fields.Copy().Merge(New("op", op)))
		}
		owner.mu.Lock()
		if owner.push == nil || owner.push.finished && q.Get("command") == "start" {
			r := newPushDeliveryRuntime(config, owner.pushState, owner.guard, q.Get("command") != "stop")
			r.authenticate, r.ownerMu = authenticate, &owner.mu
			r.send = func(row *Object, id float64) string {
				response, err := http.Post(provider, "application/json", bytes.NewReader(Encode(New("subscription", row, "messageId", id))))
				if err != nil {
					return "provider-unavailable"
				}
				defer response.Body.Close()
				data, err := io.ReadAll(response.Body)
				if err != nil {
					return "provider-unavailable"
				}
				v, _ := Decode(data)
				return str(obj(v).Get("code"))
			}
			owner.push = r
			go r.run()
		}
		owner.mu.Unlock()
		result := owner.NotificationRuntime(config, str(q.Get("command")), authenticate)
		checkpoint := owner.Checkpoint()
		result.Set("guard", checkpoint.Get("guard"))
		obj(result.Get("value")).Set("state", checkpoint.Get("push"))
		output := Encode(New("value", result))
		if _, err := os.Stdout.Write(append(output, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
}

type pushWorker struct {
	cmd           *exec.Cmd
	input         io.WriteCloser
	output        *bufio.Scanner
	config, state *Object
	guard         *Object
	auth          *Object
	t             *testing.T
}

func startPushWorker(t *testing.T, provider string, config, state *Object, guard ...*Object) *pushWorker {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestPushNativeWorker$", "--", "--push-provider", provider)
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	worker := &pushWorker{cmd: cmd, input: input, output: bufio.NewScanner(output), config: config, state: state, t: t}
	if len(guard) > 0 {
		worker.guard = guard[0]
	}
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	})
	return worker
}
func (w *pushWorker) request(command string, fields ...*Object) *Object {
	w.t.Helper()
	q := New("command", command, "config", w.config, "state", w.state, "guard", w.guard, "auth", w.auth)
	if len(fields) > 0 {
		q.Merge(fields[0])
	}
	if _, err := w.input.Write(append(Encode(q), '\n')); err != nil {
		w.t.Fatal(err)
	}
	if !w.output.Scan() {
		w.t.Fatal("native worker ended without its reply", w.output.Err())
	}
	value, err := Decode(w.output.Bytes())
	if err != nil {
		w.t.Fatal(err)
	}
	reply := obj(obj(value).Get("value"))
	if reply.Has("error") {
		w.t.Fatal(reply.Get("error"))
	}
	w.guard = obj(reply.Get("guard"))
	result := obj(reply.Get("value"))
	w.state = obj(result.Get("state"))
	w.auth = obj(w.state.Get("auth"))
	return result
}
func waitForPush(t *testing.T, check func() bool) {
	t.Helper()
	until := time.Now().Add(10 * time.Second)
	for !check() {
		if time.Now().After(until) {
			t.Fatal("native push condition did not recover")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// The delivery worker is a client of an independent application auth owner.
// Killing delivery must not replace the auth owner or its observations.
func startPushAuthOwner(t *testing.T, root, user string) string {
	t.Helper()
	directory, err := os.MkdirTemp("", "clara-push-auth-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(directory) })
	path := filepath.Join(directory, "owner.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	owner := auth.NewOwner(root, user)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "invalid request", 400)
			return
		}
		value, err := Decode(data)
		if err != nil {
			http.Error(w, "invalid JSON", 400)
			return
		}
		q := obj(value)
		op := str(q.Get("op"))
		if op != "profiles" && op != "deviceBinding" {
			http.Error(w, "unknown operation", 400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(Encode(New("value", owner.Call(op, q))))
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close(); owner.Close() })
	return path
}

func pushWorkerFixture(t *testing.T, users ...string) (*Object, map[string]string) {
	t.Helper()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	root := t.TempDir()
	shared := filepath.Join(root, "shared")
	if err := os.MkdirAll(shared, 0700); err != nil {
		t.Fatal(err)
	}
	profiles := []any{}
	paths := map[string]string{}
	for _, user := range users {
		profiles = append(profiles, New("id", user, "label", user))
		directory := filepath.Join(root, "users", user)
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(directory, "push.json")
		paths[user] = path
		if err := os.WriteFile(path, Encode([]any{pushRow(user)}), 0600); err != nil {
			t.Fatal(err)
		}
		c := autonomyClient{t: t}
		c.ok("notification", New("command", "post", "directory", filepath.Join(directory, "chats"), "message", "A private note that must never reach Firebase", "key", "one", "now", 1000))
	}
	if err := os.WriteFile(filepath.Join(shared, "users.json"), Encode(New("users", profiles)), 0600); err != nil {
		t.Fatal(err)
	}
	credential := filepath.Join(root, "service-account.json")
	os.WriteFile(credential, []byte("{}"), 0600)
	return New("root", root, "authSocketPath", startPushAuthOwner(t, root, users[0]), "defaultUser", users[0], "credentialPath", credential, "firebasePath", filepath.Join(root, "firebase.json")), paths
}
func TestPushWorkerRetainsProviderResultAcrossProcessReplacement(t *testing.T) {
	config, paths := pushWorkerFixture(t, "blocked", "healthy")
	var mu sync.Mutex
	calls := map[string]int{}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		var request map[string]json.RawMessage
		if err := json.NewDecoder(q.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		value, _ := Decode(request["subscription"])
		id := str(obj(value).Get("id"))
		mu.Lock()
		calls[id]++
		count := calls[id]
		mu.Unlock()
		if id == "blocked" && count == 1 {
			if err := os.Rename(paths[id], paths[id]+".retained"); err != nil {
				t.Error(err)
			}
		}
		io.WriteString(w, `{"code":""}`)
	}))
	defer provider.Close()
	worker := startPushWorker(t, provider.URL, config, nil)
	worker.request("start")
	worker.request("start")
	waitForPush(t, func() bool {
		reply := worker.request("start")
		return len(obj(obj(reply.Get("state")).Get("pending")).Keys()) == 1 && num(obj(pushRows(t, paths["healthy"])[0]).Get("afterId")) == 1
	})
	if worker.request("stop").Get("done") == true {
		t.Fatal("stop discarded a retained provider result")
	}
	state, guard := worker.state, worker.guard
	if err := worker.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	worker.cmd.Wait()
	worker = startPushWorker(t, provider.URL, config, state, guard)
	worker.request("start")
	if err := os.Rename(paths["blocked"]+".retained", paths["blocked"]); err != nil {
		t.Fatal(err)
	}
	waitForPush(t, func() bool { return len(obj(obj(worker.request("start").Get("state")).Get("pending")).Keys()) == 0 })
	// Lose the acknowledgement after publication and replay the older retained result.
	if err := worker.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	worker.cmd.Wait()
	worker = startPushWorker(t, provider.URL, config, state, guard)
	worker.request("start")
	waitForPush(t, func() bool { return len(obj(obj(worker.request("start").Get("state")).Get("pending")).Keys()) == 0 })
	for _, path := range paths {
		if num(obj(pushRows(t, path)[0]).Get("afterId")) != 1 {
			t.Fatal("accepted notification was lost")
		}
	}
	mu.Lock()
	observed := map[string]int{"blocked": calls["blocked"], "healthy": calls["healthy"]}
	mu.Unlock()
	if observed["blocked"] != 1 || observed["healthy"] != 1 {
		t.Fatalf("provider effects repeated: %v", observed)
	}
	waitForPush(t, func() bool { return worker.request("stop").Get("done") == true })
	worker.input.Close()
	if err := worker.cmd.Wait(); err != nil {
		t.Fatal(err)
	}
}
func TestPushWorkerRecoversProfileDiscoveryAndCredentials(t *testing.T) {
	config, paths := pushWorkerFixture(t, "user-1")
	credential := str(config.Get("credentialPath"))
	os.Remove(credential)
	var mu sync.Mutex
	calls := 0
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()
		io.WriteString(w, `{"code":""}`)
	}))
	defer provider.Close()
	worker := startPushWorker(t, provider.URL, config, nil)
	worker.request("start")
	mu.Lock()
	if calls != 0 {
		t.Fatal("missing credentials dispatched a request")
	}
	mu.Unlock()
	os.WriteFile(credential, []byte("{}"), 0600)
	worker.request("wake")
	waitForPush(t, func() bool { return num(obj(pushRows(t, paths["user-1"])[0]).Get("afterId")) == 1 })
	profilePath := filepath.Join(str(config.Get("root")), "shared", "users.json")
	os.Rename(profilePath, profilePath+".retained")
	worker.request("wake")
	waitForPush(t, func() bool { return len(obj(worker.request("start").Get("problems")).Keys()) > 0 })
	os.Rename(profilePath+".retained", profilePath)
	worker.request("wake")
	waitForPush(t, func() bool { return len(obj(worker.request("start").Get("problems")).Keys()) == 0 })
	waitForPush(t, func() bool { return worker.request("stop").Get("done") == true })
	worker.input.Close()
	if err := worker.cmd.Wait(); err != nil {
		t.Fatal(fmt.Sprint(err))
	}
}

func TestPushWorkerSharesAcknowledgedRegistryObservations(t *testing.T) {
	config, paths := pushWorkerFixture(t, "user-1")
	directory := filepath.Dir(paths["user-1"])
	c := autonomyClient{t: t}
	c.ok("notification", New("command", "subscriptions", "directory", directory))
	if err := os.Rename(paths["user-1"], paths["user-1"]+".retained"); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	calls := 0
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()
		io.WriteString(w, `{"code":""}`)
	}))
	defer provider.Close()
	worker := startPushWorker(t, provider.URL, config, nil, c.guard)
	queueKey := filepath.Join(directory, "chats") + "\x00" + notificationsID + "\x00completed-job"
	worker.guard.Ensure("queues").Set(queueKey, true)
	worker.request("start")
	waitForPush(t, func() bool { return obj(worker.request("start").Get("problems")).Has("user-1") })
	history := filepath.Join(directory, "chats", notificationsID+".md")
	row, err := Read(filepath.Dir(history), notificationsID)
	if err != nil {
		t.Fatal(err)
	}
	worker.request("start", New("conversation", New("op", "autonomy", "action", "mutation", "command", "delete", "directory", filepath.Dir(history), "sessionId", notificationsID, "observed", row.Get("fingerprint"), "now", 2000)))
	if worker.guard.Ensure("files").Get(history) != "deleted:"+history || worker.guard.Ensure("queues").Has(queueKey) {
		t.Fatal("background delivery overwrote newer Core deletion or queue observations")
	}
	mu.Lock()
	if calls != 0 {
		t.Fatal("unavailable registry dispatched work")
	}
	mu.Unlock()
	if err := os.Rename(paths["user-1"]+".retained", paths["user-1"]); err != nil {
		t.Fatal(err)
	}
	worker.request("wake", New("conversation", New("op", "autonomy", "action", "notification", "command", "post", "directory", filepath.Dir(history), "message", "After deletion", "key", "fresh", "now", 3000)))
	waitForPush(t, func() bool { return num(obj(pushRows(t, paths["user-1"])[0]).Get("afterId")) == 2 })
	waitForPush(t, func() bool { return worker.request("stop").Get("done") == true })
	worker.input.Close()
	if err := worker.cmd.Wait(); err != nil {
		t.Fatal(err)
	}
}
func TestPushWorkerSharesAuthenticationOwnerObservations(t *testing.T) {
	config, paths := pushWorkerFixture(t, "user-1")
	root := str(config.Get("root"))
	observation := auth.Run(New("root", root, "defaultUser", "user-1", "op", "profiles"))
	if observation.Has("error") {
		t.Fatal(observation.Get("error"))
	}
	for _, name := range []string{"users.json", "users.initialized"} {
		if err := os.Rename(filepath.Join(root, "shared", name), filepath.Join(root, "shared", name)+".retained"); err != nil {
			t.Fatal(err)
		}
	}
	var mu sync.Mutex
	calls := 0
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()
		io.WriteString(w, `{"code":""}`)
	}))
	defer provider.Close()
	worker := startPushWorker(t, provider.URL, config, nil)
	worker.auth = obj(observation.Get("state"))
	worker.request("start")
	waitForPush(t, func() bool { return obj(worker.request("start").Get("problems")).Has("profiles") })
	mu.Lock()
	if calls != 0 {
		t.Fatal("lost profiles were replaced with the default profile")
	}
	mu.Unlock()
	if num(obj(pushRows(t, paths["user-1"])[0]).Get("afterId")) != 0 {
		t.Fatal("missing profile state acknowledged a notice")
	}
	for _, name := range []string{"users.json", "users.initialized"} {
		if err := os.Rename(filepath.Join(root, "shared", name)+".retained", filepath.Join(root, "shared", name)); err != nil {
			t.Fatal(err)
		}
	}
	worker.request("wake")
	waitForPush(t, func() bool { return num(obj(pushRows(t, paths["user-1"])[0]).Get("afterId")) == 1 })
	waitForPush(t, func() bool { return worker.request("stop").Get("done") == true })
	worker.input.Close()
	if err := worker.cmd.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestPushWorkerCanStopWhileAuthenticationOwnerIsStalled(t *testing.T) {
	config, _ := pushWorkerFixture(t, "user-1")
	directory, err := os.MkdirTemp("", "push-stalled-auth-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(directory)
	path := filepath.Join(directory, "owner.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	var once sync.Once
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		once.Do(func() { close(entered) })
		<-r.Context().Done()
	})}
	go server.Serve(listener)
	defer server.Close()
	config.Set("authSocketPath", path)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("provider send bypassed unavailable authentication")
	}))
	defer provider.Close()
	worker := startPushWorker(t, provider.URL, config, nil)
	worker.request("start")
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("notification worker never queried authentication")
	}
	// A blocked lookup must not hold the conversation mutex or prevent its own
	// cancellation. This uses the real subprocess protocol, not a mocked mutex.
	stopped := make(chan error, 1)
	go func() {
		input := New("command", "stop", "config", config)
		_, err := worker.input.Write(append(Encode(input), '\n'))
		if err == nil && !worker.output.Scan() {
			err = fmt.Errorf("worker failed to acknowledge stop: %v", worker.output.Err())
		}
		stopped <- err
	}()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("authentication wait blocked notification shutdown")
	}
	waitForPush(t, func() bool { return worker.request("stop").Get("done") == true })
}
