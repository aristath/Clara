// Disposable HTTP owner used by the existing TS regression fixtures. This entry
// is built only by the test setup and refuses roots outside the temporary tree.
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/aristath/Clara/packages/core"
	"github.com/aristath/Clara/packages/core/domains"
	auth "github.com/aristath/go-auth"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func main() {
	if handled, err := core.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	socketPath := flag.String("socket", "", "disposable fixture socket")
	library := flag.String("library", "", "disposable browser fixture library")
	native := flag.Bool("native", false, "retained native fixture role")
	leaves := flag.String("leaves", "", "disposable finite callback socket")
	nativeSocket := flag.String("native-socket", "", "independent native fixture socket")
	nativeRoot := flag.String("root", "", "single disposable native root")
	flag.Parse()
	if *library != "" {
		if err := runLibrary(*library, os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if *socketPath == "" {
		panic("an explicit disposable socket is required")
	}
	if *native {
		if err := runNativeFixture(*socketPath, *leaves, *nativeRoot); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	base, err := storage.CanonicalWritePath(os.TempDir())
	if err != nil {
		panic(err)
	}
	var mu sync.Mutex
	owners := map[string]*auth.Owner{}
	applications := map[string]*domains.Handler{}
	effectSockets := map[string]string{}
	servers := []*core.Server{}
	listeners := []net.Listener{}
	var handler http.Handler
	handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Clara-Proxy-Owner") != "1" {
			http.Error(w, "Private fixture request required", 403)
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 50*1024*1024))
		if err != nil {
			http.Error(w, "Invalid fixture request", 400)
			return
		}
		value, err := j.Decode(data)
		q := object(value)
		if err != nil || q == nil {
			http.Error(w, "Invalid fixture request", 400)
			return
		}
		root, _ := q.Get("root").(string)
		if r.URL.Path == "/_clara/domains" {
			root, _ = q.Get("_testRoot").(string)
		}
		root, err = storage.CanonicalWritePath(root)
		relative, relErr := filepath.Rel(base, root)
		if err != nil || relErr != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			http.Error(w, "Only disposable roots are allowed", 403)
			return
		}
		mu.Lock()
		owner := owners[root]
		if owner == nil {
			owner = auth.NewOwner(root, "user-1")
			owners[root] = owner
		}
		mu.Unlock()
		if q.Get("op") == "_test_open_root" {
			var resumePlaybooks *domains.Handler
			mu.Lock()
			if applications[root] == nil {
				appRoot, _ := q.Get("appRoot").(string)
				if err := storage.MkdirAll(root, 0700); err != nil {
					mu.Unlock()
					http.Error(w, err.Error(), 500)
					return
				}
				domain := domains.New(root, appRoot, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
					if core.NativeExecutionEffect(action, args) || action == "authObservations" {
						return callFixtureNative(ctx, *nativeSocket, root, action, user, args)
					}
					mu.Lock()
					socket := effectSockets[root]
					mu.Unlock()
					if socket == "" {
						if action == "domainObservations" {
							return nil, nil
						}
						return nil, fmt.Errorf("Fixture execution effects are not enabled")
					}
					return core.CallLegacyEffect(ctx, &url.URL{Scheme: "unix", Path: socket}, "", action, user, args)
				})
				domain.ConfigureExecution(func(context.Context) ([]any, error) {
					reply := owner.Call("profiles", nil)
					if reply.Has("error") {
						return nil, fmt.Errorf("%v", reply.Get("error"))
					}
					profiles, _ := reply.Get("result").([]any)
					ids := []any{}
					for _, value := range profiles {
						ids = append(ids, object(value).Get("id"))
					}
					return ids, nil
				})
				listener, err := core.ListenOwnerSocket(filepath.Join(root, core.OwnerSocketName))
				if err != nil {
					mu.Unlock()
					http.Error(w, err.Error(), 500)
					return
				}
				application := core.NewServer("", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if !core.IsOwnerRequest(r, "") {
						http.Error(w, "Private fixture request required", 403)
						return
					}
					if r.URL.Path == "/_clara/auth" {
						handler.ServeHTTP(w, r)
						return
					}
					r = r.WithContext(domains.WithConsumer(r.Context(), core.OwnerProcess(r)))
					serveDomain(w, r, domain)
				}))
				applications[root] = domain
				servers = append(servers, application)
				listeners = append(listeners, listener)
				go application.Serve(listener)
				// A replaced application entry restarts its native supervisor, as
				// production does. Fresh storage-only fixtures do not start work.
				observed, err := callFixtureNative(r.Context(), *nativeSocket, root, "domainObservations", "user-1", j.New())
				if err != nil {
					mu.Unlock()
					http.Error(w, err.Error(), 503)
					return
				}
				for _, value := range object(observed).Get("active").([]any) {
					if object(value).Get("domain") == "playbook-queue" {
						resumePlaybooks = domain
						break
					}
				}
			}
			mu.Unlock()
			if resumePlaybooks != nil {
				resumePlaybooks.StartPlaybooks()
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(j.Encode(j.New("value", j.New("result", nil))))
			return
		}
		if q.Get("op") == "_test_enable_effects" {
			socket, _ := q.Get("effectSocket").(string)
			relative, err := filepath.Rel(base, socket)
			if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
				http.Error(w, "Only disposable callbacks allowed", 403)
				return
			}
			mu.Lock()
			effectSockets[root] = socket
			mu.Unlock()
			_, _ = w.Write(j.Encode(j.New("value", j.New("result", nil))))
			return
		}
		if r.URL.Path == "/_clara/domains" {
			mu.Lock()
			domain := applications[root]
			mu.Unlock()
			if domain == nil {
				http.Error(w, "Disposable application root is not open", 503)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(data))
			serveDomain(w, r, domain)
			return
		}
		var reply *j.Object
		now, _ := q.Get("now").(float64)
		if now == 0 {
			now = float64(time.Now().UnixMilli())
		}
		switch q.Get("op") {
		case "browserUser":
			if at, ok := q.Get("at").(float64); ok {
				now = at
			}
			cookie, _ := q.Get("cookie").(string)
			reply = j.New("result", owner.BrowserUser(cookie, now))
		case "_test_sessionCookies":
			user, _ := q.Get("user").(string)
			cookies, err := owner.SessionCookies(user, now)
			if err != nil {
				reply = j.New("error", err.Error())
			} else {
				rows := []any{}
				for _, cookie := range cookies {
					rows = append(rows, cookie)
				}
				reply = j.New("result", rows)
			}
		default:
			op, _ := q.Get("op").(string)
			reply = owner.Call(op, q)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(j.Encode(j.New("value", reply)))
	})
	listener, err := net.Listen("unix", *socketPath)
	if err != nil {
		panic(err)
	}
	if err := storage.Chmod(*socketPath, 0600); err != nil {
		panic(err)
	}
	server := core.NewServer("", handler)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	go func() {
		<-ctx.Done()
		deadline, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		mu.Lock()
		active := []*domains.Handler{}
		for _, domain := range applications {
			active = append(active, domain)
		}
		mu.Unlock()
		for _, domain := range active {
			_ = domain.DetachExecution(deadline)
		}
		_ = server.Shutdown(deadline)
	}()
	fmt.Println("CORE_TEST_OWNER " + *socketPath)
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
	// All request servers have stopped before teardown. Callback listeners can
	// still reenter the fixture while native owners retain their final state.
	mu.Lock()
	closingServers := append([]*core.Server{}, servers...)
	closingListeners := append([]net.Listener{}, listeners...)
	closingDomains := []*domains.Handler{}
	closingOwners := []*auth.Owner{}
	for _, domain := range applications {
		closingDomains = append(closingDomains, domain)
	}
	for _, owner := range owners {
		closingOwners = append(closingOwners, owner)
	}
	mu.Unlock()
	for _, server := range closingServers {
		_ = server.Close()
	}
	for _, listener := range closingListeners {
		_ = listener.Close()
	}
	for _, domain := range closingDomains {
		domain.Close()
	}
	for _, owner := range closingOwners {
		owner.Close()
	}
}

func serveDomain(w http.ResponseWriter, r *http.Request, domain *domains.Handler) {
	r = r.WithContext(domains.WithConsumer(r.Context(), core.OwnerProcess(r)))
	if r.Method == "POST" && r.URL.Path == "/_clara/domains" {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		value, _ := j.Decode(data)
		input := object(value)
		if input != nil && input.Get("domain") == "_test-http" {
			serveTestRoute(w, r, domain, input)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(data))
	}
	if !domain.Serve(w, r, "", true) {
		http.NotFound(w, r)
	}
}

func serveTestRoute(w http.ResponseWriter, r *http.Request, domain *domains.Handler, input *j.Object) {
	method, _ := input.Get("method").(string)
	path, _ := input.Get("path").(string)
	user, _ := input.Get("user").(string)
	data := j.Encode(input.Get("value"))
	if raw, ok := input.Get("raw").(string); ok {
		data = []byte(raw)
	}
	if raw, ok := input.Get("rawBase64").(string); ok {
		var err error
		data, err = base64.StdEncoding.DecodeString(raw)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
	}
	ctx := r.Context()
	if now, ok := input.Get("now").(float64); ok {
		ctx = domains.WithConversationTime(ctx, time.UnixMilli(int64(now)))
	}
	request, err := http.NewRequestWithContext(ctx, method, "http://fixture"+path, bytes.NewReader(data))
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	if headers := object(input.Get("headers")); headers != nil {
		for _, key := range headers.Keys() {
			value, _ := headers.Get(key).(string)
			request.Header.Set(key, value)
		}
	}
	if input.Get("localMedia") == true {
		request = request.WithContext(domains.WithLocalMediaAccess(request.Context(), true))
	}
	if stores := object(input.Get("stores")); stores != nil {
		events, _ := stores.Get("events").(string)
		handle, _ := stores.Get("handle").(string)
		todos, _ := stores.Get("todos").(string)
		request = request.WithContext(domains.WithAgendaStores(request.Context(), events, handle, todos))
	}
	response := httptest.NewRecorder()
	if !domain.Serve(response, request, user, false) {
		response.WriteHeader(404)
	}
	value, err := j.Decode(response.Body.Bytes())
	headers := j.New()
	for name, values := range response.Header() {
		headers.Set(name, strings.Join(values, ", "))
	}
	reply := j.New("result", value, "status", response.Code, "headers", headers)
	if response.Code >= 400 {
		reply.Set("error", object(value).Get("message"))
		reply.Set("status", response.Code)
	}
	if input.Get("binary") == true && response.Code < 400 {
		reply.Set("rawBase64", base64.StdEncoding.EncodeToString(response.Body.Bytes()))
	} else if err != nil {
		reply.Set("error", err.Error())
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(j.Encode(j.New("value", reply)))
}
