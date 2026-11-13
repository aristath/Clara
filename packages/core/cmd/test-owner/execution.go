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

// Each browser fixture has one disposable executor, independent of Core loss.
// The finite observation relay allows faults below the real application owner.
func runNativeFixture(socket, leaves, root string) error {
	for _, path := range []string{socket, leaves, root} {
		if path == "" {
			return errors.New("An explicit disposable root and sockets are required")
		}
		if _, err := disposableRoot(path); err != nil {
			return err
		}
	}
	listener, err := core.ListenOwnerSocket(socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	var mu sync.Mutex
	var provider *domains.ExecutionProvider
	observer := ""
	closing := false
	server := core.NewServer("", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !core.IsOwnerRequest(r, "") {
			http.Error(w, "Private fixture request required", 403)
			return
		}
		if r.Method == "GET" && r.URL.Path == "/_clara/terminal" {
			mu.Lock()
			active := provider
			mu.Unlock()
			if active == nil {
				http.Error(w, "Native fixture is not ready", 503)
				return
			}
			core.ExecutionHandler(active).ServeHTTP(w, r)
			return
		}
		if r.Method != "POST" || r.URL.Path != "/_clara/effects" {
			http.Error(w, "Private fixture effect required", 403)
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
		if _, err := j.DecodeSpecialNumbers(q, values(q.Get("numbers"))); err != nil {
			http.Error(w, err.Error(), 400)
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
			observer = storage.WriterIdentity(int(pid))
			mu.Unlock()
			_, _ = w.Write([]byte(`{"value":{"result":null}}`))
			return
		}
		if provider == nil {
			if closing {
				mu.Unlock()
				http.Error(w, "Native fixture is draining", 503)
				return
			}
			provider = domains.NewExecutionProvider(root, func(ctx context.Context, action, user string, args any) (any, error) {
				return core.CallExecutionApplication(ctx, &url.URL{Scheme: "unix", Path: filepath.Join(root, core.OwnerSocketName)}, action, user, args)
			})
			if err := core.RetainExecutionInventory(provider, &url.URL{Scheme: "unix", Path: filepath.Join(root, core.OwnerSocketName)}, "user-1"); err != nil {
				mu.Unlock()
				http.Error(w, err.Error(), 500)
				return
			}
		}
		active := provider
		observe := observer != "" && observer == core.OwnerProcess(r)
		mu.Unlock()
		stream := q.Get("action") == "contextProvider" && object(q.Get("args")).Get("provider") == "playbook-transport"
		ack := q.Get("action") == "jobProvider" && object(q.Get("args")).Get("command") == "ack"
		args := object(q.Get("args"))
		inventory := q.Get("action") == "domainObservations" && (args == nil || len(args.Keys()) == 0 || args.Has("playbookRuntimeInventory") || args.Has("contextSnapshot"))
		if observe && !inventory && (q.Get("action") == "domainObservations" || stream || ack) {
			value, err := core.CallOwnerEffect(r.Context(), &url.URL{Scheme: "unix", Path: leaves}, "", j.String(q.Get("action")), j.String(q.Get("userId")), q.Get("args"))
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
		core.ExecutionHandler(active).ServeHTTP(w, r)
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
	active := provider
	mu.Unlock()
	deadline, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if active != nil {
		err = errors.Join(err, active.Close(deadline))
	}
	return errors.Join(err, server.Shutdown(deadline))
}

func values(v any) []any { rows, _ := v.([]any); return rows }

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
