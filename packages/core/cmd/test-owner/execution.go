package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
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
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The test application can be killed independently of its real retained native
// providers. Both processes accept only roots inside the disposable tree.
func runNativeFixture(socket, leaves, fixedRoot string) error {
	if fixedRoot != "" {
		if _, err := disposableRoot(fixedRoot); err != nil {
			return err
		}
	}
	listener, err := core.ListenOwnerSocket(socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	var mu sync.Mutex
	providers := map[string]*domains.ExecutionProvider{}
	rootServers := []*core.Server{}
	effects := map[string]string{}
	observers := map[string]string{}
	closing := false
	server := core.NewServer("", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if core.IsOwnerRequest(r, "") && r.Method == "GET" && r.URL.Path == "/_clara/terminal" && fixedRoot != "" {
			mu.Lock()
			provider := providers[fixedRoot]
			mu.Unlock()
			if provider == nil {
				http.Error(w, "Native fixture is not ready", 503)
				return
			}
			core.ExecutionHandler(provider).ServeHTTP(w, r)
			return
		}
		if !core.IsOwnerRequest(r, "") || r.Method != "POST" {
			http.Error(w, "Private fixture request required", 403)
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 50*1024*1024))
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		value, err := j.Decode(data)
		q := object(value)
		if err != nil || q == nil {
			http.Error(w, "Invalid fixture request", 400)
			return
		}
		rootValue := q.Get("_testRoot")
		observe := false
		if rootValue == nil && fixedRoot != "" {
			rootValue = fixedRoot
		} else if rootValue == nil {
			// Unwrap only after decoding transport metadata: moving request to
			// args otherwise leaves its special-number paths at the old depth.
			if numbers, ok := q.Get("numbers").([]any); ok {
				if _, err := j.DecodeSpecialNumbers(q, numbers); err != nil {
					http.Error(w, err.Error(), 400)
					return
				}
				q.Del("numbers")
			}
			forwarded := object(q.Get("args"))
			rootValue = forwarded.Get("_testRoot")
			observe = forwarded.Get("_testObserve") == true
			q.Set("args", forwarded.Get("request"))
			safe, numbers := j.EncodeSpecialNumbers(q)
			if len(numbers) > 0 {
				object(safe).Set("numbers", numbers)
			}
			data = j.Encode(safe)
		}
		root, err := disposableRoot(j.String(rootValue))
		if err != nil || q == nil {
			http.Error(w, "Only disposable roots are allowed", 403)
			return
		}
		mu.Lock()
		if q.Get("op") == "_test_observer" {
			pid, ok := q.Get("pid").(float64)
			if !ok || pid < 1 {
				mu.Unlock()
				http.Error(w, "A live fixture process is required", 400)
				return
			}
			observers[root] = storage.WriterIdentity(int(pid))
			mu.Unlock()
			_, _ = w.Write([]byte(`{"value":{"result":null}}`))
			return
		}
		if q.Get("op") == "_test_enable_effects" {
			socket := j.String(q.Get("effectSocket"))
			if _, err := disposableRoot(socket); err != nil {
				mu.Unlock()
				http.Error(w, err.Error(), 403)
				return
			}
			effects[root] = socket
			mu.Unlock()
			_, _ = w.Write([]byte(`{"value":{"result":null}}`))
			return
		}
		provider := providers[root]
		if provider == nil {
			if closing {
				mu.Unlock()
				http.Error(w, "Native fixture is draining", 503)
				return
			}
			provider = domains.NewExecutionProvider(root, func(ctx context.Context, action, user string, args any) (any, error) {
				mu.Lock()
				socket := effects[root]
				mu.Unlock()
				if socket == "" {
					socket = leaves
				}
				return core.CallExecutionApplication(ctx, &url.URL{Scheme: "unix", Path: filepath.Join(root, core.OwnerSocketName)},
					&url.URL{Scheme: "unix", Path: socket}, "", action, user, args)
			})
			if err := core.RetainExecutionInventory(provider, &url.URL{Scheme: "unix", Path: filepath.Join(root, core.OwnerSocketName)}, "user-1"); err != nil {
				mu.Unlock()
				http.Error(w, err.Error(), 500)
				return
			}
			if fixedRoot == "" {
				// Standalone CLI and bundled child fixtures use production socket
				// paths, reaching this same provider without module-loader mocks.
				listener, err := core.ListenOwnerSocket(filepath.Join(root, core.ExecutionSocketName))
				if err != nil {
					mu.Unlock()
					http.Error(w, err.Error(), 500)
					return
				}
				application := core.NewServer("", core.ExecutionHandler(provider))
				rootServers = append(rootServers, application)
				go application.Serve(listener)
			}
			providers[root] = provider
		}
		callback := effects[root]
		observe = observe || observers[root] != "" && observers[root] == core.OwnerProcess(r)
		mu.Unlock()
		// Fault injection stays in the disposable harness. Node-origin queries
		// bypass it, so synchronous clients cannot wait on their own event loop.
		stream := q.Get("action") == "contextProvider" && object(q.Get("args")).Get("provider") == "playbook-transport"
		ack := q.Get("action") == "jobProvider" && object(q.Get("args")).Get("command") == "ack"
		args := object(q.Get("args"))
		inventory := q.Get("action") == "domainObservations" && (args != nil && len(args.Keys()) == 0 || args.Has("playbookRuntimeInventory") || args.Has("contextSnapshot"))
		if observe && callback != "" && !inventory && (q.Get("action") == "domainObservations" || stream || ack) {
			value, err := core.CallLegacyEffect(r.Context(), &url.URL{Scheme: "unix", Path: callback}, "", j.String(q.Get("action")), j.String(q.Get("userId")), q.Get("args"))
			if err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
			safe, numbers := j.EncodeSpecialNumbers(j.New("value", value))
			if len(numbers) > 0 {
				object(safe).Set("numbers", numbers)
			}
			_, _ = w.Write(j.Encode(safe))
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(data))
		core.ExecutionHandler(provider).ServeHTTP(w, r)
	}))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	fmt.Println("CORE_TEST_OWNER " + socket)
	select {
	case err = <-served:
	case <-ctx.Done():
	}
	mu.Lock()
	closing = true
	active := []*domains.ExecutionProvider{}
	for _, provider := range providers {
		active = append(active, provider)
	}
	mu.Unlock()
	for _, provider := range active {
		deadline, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		failure := provider.Close(deadline)
		cancel()
		err = errors.Join(err, failure)
	}
	deadline, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err = errors.Join(err, server.Shutdown(deadline))
	for _, application := range rootServers {
		err = errors.Join(err, application.Shutdown(deadline))
	}
	return err
}

func callFixtureNative(ctx context.Context, socket, root, action, user string, args any) (any, error) {
	return core.CallLegacyEffect(ctx, &url.URL{Scheme: "unix", Path: socket}, "", action, user,
		j.New("_testRoot", root, "_testObserve", true, "request", args))
}

func disposableRoot(raw string) (string, error) {
	base, err := storage.CanonicalWritePath(os.TempDir())
	if err != nil {
		return "", err
	}
	root, err := storage.CanonicalWritePath(raw)
	if err != nil {
		return "", err
	}
	relative, err := filepath.Rel(base, root)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", errors.New("Only disposable fixture paths are allowed")
	}
	return root, nil
}
