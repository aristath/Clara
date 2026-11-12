package core

import (
	"context"
	"errors"
	ui "github.com/aristath/Clara/apps/clara-ui"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/aristath/Clara/packages/core/domains"
)

// Application composes the authoritative native owners with the remaining
// execution host. An attempted native operation never falls through to Node.
type Application struct {
	http.Handler
	authentication *AuthApplication
	domains        *domains.Handler
}

func NewApplication(root, appRoot, defaultUser, credential string, execution *url.URL) *Application {
	authentication := NewAuthApplication(root, defaultUser, credential, execution)
	domain := domains.New(root, appRoot, defaultUser, func(ctx context.Context, action, user string, args any) (any, error) {
		if NativeExecutionEffect(action, args) {
			return CallOwnerEffect(ctx, execution, credential, action, user, args)
		}
		return nil, errors.New("Unknown native execution effect: " + action)
	})
	home, _ := os.UserHomeDir()
	domain.ConfigureNotifications(filepath.Join(home, ".config/clara/firebase-service-account.json"), func(ctx context.Context, op string, fields *j.Object) (*j.Object, error) {
		if err := authentication.restore(ctx); err != nil {
			return nil, err
		}
		reply := authentication.owner.Call(op, fields)
		return reply, authentication.remember(ctx)
	})
	domain.ConfigureExecution(func(ctx context.Context) ([]any, error) {
		if err := authentication.restore(ctx); err != nil {
			return nil, err
		}
		reply := authentication.owner.Call("profiles", nil)
		if reply.Has("error") {
			return nil, errors.New(j.String(reply.Get("error")))
		}
		if err := authentication.remember(ctx); err != nil {
			return nil, err
		}
		profiles, _ := reply.Get("result").([]any)
		ids := []any{}
		for _, value := range profiles {
			profile, _ := value.(*j.Object)
			ids = append(ids, profile.Get("id"))
		}
		return ids, nil
	})
	authentication.logoutPush = domain.RemoveBrowserPush
	authentication.seedIdentity = domain.SeedIdentity
	domain.SetStreamEffect(func(ctx context.Context, action, user string, args any) (*http.Response, error) {
		if action == "audioStream" || action == "liveSource" && (obj(args).Get("channel") == "input" || obj(args).Get("channel") == "output") {
			return OpenOwnerEffect(ctx, execution, credential, action, user, args)
		}
		return nil, errors.New("Unknown native stream: " + action)
	})

	terminal := newTerminalProxy(execution)
	remaining := ui.NewHandler(os.DirFS(filepath.Join(appRoot, "apps/clara-ui/web")), os.DirFS(filepath.Join(appRoot, "apps/clara-ui/templates")), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			authJSON(w, 404, j.New("message", "Not found"))
		} else {
			http.NotFound(w, r)
		}
	}))
	handler := authentication.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		identity, _ := IdentityFrom(r)
		if r.URL.Path == "/api/terminal/ws" {
			terminal.ServeHTTP(w, r)
			return
		}
		r = r.WithContext(domains.WithConsumer(r.Context(), OwnerProcess(r)))
		r = r.WithContext(domains.WithBrowserUser(r.Context(), identity.AuthenticatedUserID))
		r = r.WithContext(domains.WithLocalMediaAccess(r.Context(), identity.LocalService && len(r.Header.Values("Cookie")) == 0))
		if !domain.Serve(w, r, identity.UserID, IsOwnerRequest(r, credential)) {
			remaining.ServeHTTP(w, r)
		}
	}))
	return &Application{Handler: handler, authentication: authentication, domains: domain}
}

// NativeExecutionEffect is the finite ownership list shared by application
// composition and disposable assembled fixtures.
func NativeExecutionEffect(action string, args any) bool {
	if action == "sounds" || action == "soundSettings" {
		return true
	}
	switch action {
	case "diagnosticMcp", "audio", "audioState", "voiceFocus", "jobProvider", "domainObservations", "playbookReferences", "playbookPrune", "playbookRuntime", "playbookGuard", "playbookCleanupReady", "liveFacts", "subconsciousActivity":
		return true
	case "contextProvider":
		q, _ := args.(*j.Object)
		switch q.Get("provider") {
		case "mcp-pool", "weather", "playbook-transport", "playbook-stream", "playbook-stream-expired":
			return true
		}
	}
	return false
}

func (a *Application) Close() {
	a.domains.Close()
	a.authentication.Close()
}

func (a *Application) DetachExecution(ctx context.Context) error {
	return a.domains.DetachExecution(ctx)
}

// The application entry owns these dispatchers independently of legacy startup.
func (a *Application) StartBackgroundServices() {
	a.domains.StartObservability()
	a.domains.StartAudio()
	a.domains.StartChatRecall()
	a.domains.StartAutomations()
	a.domains.StartCalendarSync()
	a.domains.StartThinking()
	a.domains.StartSoul()
	a.domains.StartPlaybooks()
	a.domains.StartServices()
}
