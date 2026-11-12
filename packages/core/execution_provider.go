package core

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/aristath/Clara/packages/core/domains"
	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

const ExecutionSocketName = "execution.sock"

// ExecutionHandler uses the same private owner effect contract as Core. A token
// on a TCP connection cannot grant access to physical handles or opaque guards.
func ExecutionHandler(provider *domains.ExecutionProvider) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !IsOwnerRequest(r, "") {
			authJSON(w, 403, j.New("error", "Private owner transport is required"))
			return
		}
		if r.URL.Path == "/_clara/terminal" && r.Method == "GET" {
			nativeTerminalSocket(w, r, provider.TerminalWorkspace)
			return
		}
		if r.URL.Path != "/_clara/effects" || r.Method != "POST" {
			authJSON(w, 404, j.New("error", "Unknown native execution effect"))
			return
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			authJSON(w, 400, j.New("error", "Invalid native execution request"))
			return
		}
		value, err := j.Decode(data)
		q, ok := value.(*j.Object)
		if err != nil || !ok {
			authJSON(w, 400, j.New("error", "Invalid native execution request"))
			return
		}
		user, ok := q.Get("userId").(string)
		if !ok {
			authJSON(w, 400, j.New("error", "Invalid native execution request"))
			return
		}
		if numbers, ok := q.Get("numbers").([]any); ok {
			if _, err := j.DecodeSpecialNumbers(q, numbers); err != nil {
				authJSON(w, 400, j.New("error", err.Error()))
				return
			}
		}
		ctx := domains.WithConsumer(r.Context(), OwnerProcess(r))
		if q.Get("action") == "audioStream" {
			provider.StreamAudio(w, r.WithContext(ctx), user, obj(q.Get("args")))
			return
		}
		if q.Get("action") == "liveSource" {
			provider.StreamLevels(w, r.WithContext(ctx), user, obj(q.Get("args")))
			return
		}
		result, err := provider.Call(ctx, j.String(q.Get("action")), user, q.Get("args"))
		if err != nil {
			authJSON(w, 500, j.New("error", err.Error()))
			return
		}
		safe, numbers := j.EncodeSpecialNumbers(j.New("value", result))
		if len(numbers) > 0 {
			safe.(*j.Object).Set("numbers", numbers)
		}
		authJSON(w, 200, safe)
	})
}

func runExecutionProvider() error {
	config, err := LoadConfig(filepath.Join("data", "runtime.json"))
	if err != nil {
		return err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	root := filepath.Join(home, ".clara")
	listener, err := ListenOwnerSocket(filepath.Join(root, ExecutionSocketName))
	if err != nil {
		return err
	}
	defer listener.Close()
	legacy := &url.URL{Scheme: "unix", Path: filepath.Join(root, LegacySocketName)}
	owner := &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}
	credential := filepath.Join(root, "shared", "service-auth.json")
	provider := domains.NewExecutionProvider(root, func(ctx context.Context, action, user string, args any) (any, error) {
		return CallExecutionApplication(ctx, owner, legacy, credential, action, user, args)
	})
	if err := RetainExecutionInventory(provider, owner, config.DefaultUser); err != nil {
		return err
	}
	server := NewServer("", ExecutionHandler(provider))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	result := make(chan error, 1)
	go func() { result <- server.Serve(listener) }()
	log.Printf("Clara native execution owner listening on %s (default profile %s)", listener.Addr(), config.DefaultUser)
	select {
	case err = <-result:
	case <-ctx.Done():
	}
	// Keep the owner endpoint available for observation and acknowledgement.
	// The application owns admission: let accepted playbooks finish their later
	// callbacks before closing raw physical admission. A Core-only replacement
	// never stops this role.
	drainExecutionPlaybooks(provider, owner, config.DefaultUser)
	if closeErr := provider.Close(context.Background()); closeErr != nil {
		return closeErr
	}
	if closeErr := server.Shutdown(context.Background()); closeErr != nil {
		return closeErr
	}
	if errors.Is(err, http.ErrServerClosed) {
		err = nil
	}
	return err
}

// RetainExecutionInventory binds the production guard handoff before serving
// any runtime calls. The disposable process fixture uses this same setup.
func RetainExecutionInventory(provider *domains.ExecutionProvider, owner *url.URL, user string) error {
	identity, err := provider.Call(context.Background(), "jobProvider", user, j.New("command", "list"))
	if err != nil {
		return err
	}
	provider.RetainRuntimeInventory(func(changes *j.Object) (*j.Object, error) {
		request := j.New("domain", "playbook-runtime-inventory", "executionHost", obj(identity).Get("host"))
		if changes != nil {
			request.Set("changes", changes)
		}
		reply, err := callOwnerDomain(context.Background(), owner, request)
		if err == nil && reply.Has("error") {
			err = errors.New(j.String(reply.Get("error")))
		}
		return obj(reply.Get("result")), err
	})
	return nil
}

func drainExecutionPlaybooks(provider *domains.ExecutionProvider, owner *url.URL, user string) {
	warned := false
	for {
		reply, err := callOwnerDomain(context.Background(), owner, j.New("domain", "playbook-queue", "command", "drain"))
		if err == nil && !reply.Has("error") {
			return
		}
		// Standalone physical users need no application dispatcher. During a
		// full service stop Core can also have exited after an earlier drain.
		// Only an actually absent listener and no held playbook guard prove that
		// boundary; an unreadable response or a live application error does not.
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED) {
			guards, failure := provider.Call(context.Background(), "playbookGuard", user, j.New("op", "list"))
			if failure == nil && len(obj(guards).Get("runs").([]any)) == 0 {
				return
			}
		}
		if !warned {
			log.Printf("Native execution retains accepted playbooks while application drain recovers: %v %s", err, j.Encode(reply))
			warned = true
		}
		time.Sleep(250 * time.Millisecond)
	}
}

// Explicit cancellation addresses the finite leaf's controller. The original
// response remains observable even when an uninterruptible action accepts late.
// There is no second receipt registry and the action request is never replayed.
func callPhysicalLeaf(ctx context.Context, legacy *url.URL, credential, user string, input *j.Object) (any, error) {
	control, stop := context.WithCancel(context.WithoutCancel(ctx))
	defer stop()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		select {
		case <-ctx.Done():
		case <-control.Done():
			return
		}
		for control.Err() == nil {
			attempt, cancel := context.WithTimeout(control, time.Second)
			value, err := CallLegacyEffect(attempt, legacy, credential, "physicalLeafCancel", user,
				j.New("physicalId", input.Get("physicalId"), "shutdown", errors.Is(context.Cause(ctx), conversations.ErrJobShutdown)))
			cancel()
			if err == nil && value == true {
				return
			}
			// A cancel can precede admission. Only the idempotent control message
			// retries; the original action is never resubmitted.
			timer := time.NewTimer(250 * time.Millisecond)
			select {
			case <-timer.C:
			case <-control.Done():
				timer.Stop()
			}
		}
	}()
	value, err := CallLegacyEffect(control, legacy, credential, "physicalLeaf", user, input)
	stop()
	<-finished
	return value, err
}

// CallExecutionApplication connects retained work to the existing application
// and finite legacy leaves, without another owner or state cache.
func CallExecutionApplication(ctx context.Context, owner, legacy *url.URL, credential, action, user string, args any) (any, error) {
	if action == "audioPublication" {
		reply, err := callOwnerDomain(ctx, owner, args.(*j.Object).Copy().Merge(j.New("domain", "audio-publication", "user", user)))
		if err == nil && reply.Has("error") {
			if reply.Get("code") == "MEDIA_PUBLICATION_DELETED" {
				err = media.ErrPublicationDeleted
			} else {
				err = errors.New(j.String(reply.Get("error")))
			}
		}
		return reply.Get("result"), err
	}
	if action == "physicalLeaf" {
		return callPhysicalLeaf(ctx, legacy, credential, user, args.(*j.Object))
	}
	if action == "executionPlaybook" {
		return callOwnerDomain(ctx, owner, args.(*j.Object))
	}
	if action == "executionSettings" || action == "terminalWorkspace" {
		domain := "execution-settings"
		if action == "terminalWorkspace" {
			domain = "terminal-workspace"
		}
		reply, err := callOwnerDomain(ctx, owner, j.New("domain", domain, "user", user))
		if err != nil {
			return nil, err
		}
		if reply.Has("error") {
			return nil, errors.New(j.String(reply.Get("error")))
		}
		return reply.Get("result"), nil
	}
	return CallLegacyEffect(ctx, legacy, credential, action, user, args)
}
