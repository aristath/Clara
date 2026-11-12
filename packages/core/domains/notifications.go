package domains

import (
	"context"
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"time"

	auth "github.com/aristath/go-auth"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// ConfigureNotifications connects the existing sender to Core's shared auth
// owner. The remaining execution host only announces readiness and quiescence.
func (h *Handler) ConfigureNotifications(credentialPath string, authenticate conversations.PushAuthentication) {
	h.notificationAuth = authenticate
	h.notificationConfig = j.New("root", h.root, "defaultUser", h.defaultUser, "firebasePath", filepath.Join(h.appRoot, "data/firebase.json"), "credentialPath", credentialPath)
	h.notificationDone = make(chan struct{})
	go func() {
		defer close(h.notificationDone)
		timer := time.NewTicker(250 * time.Millisecond)
		defer timer.Stop()
		warning := ""
		for {
			value, err := h.notificationRuntime(h.done, "resume")
			message := ""
			if err != nil {
				message = err.Error()
			} else if problems, ok := value.Get("problems").(*j.Object); ok && len(problems.Keys()) > 0 {
				message = string(j.Encode(problems))
			}
			if message != warning {
				warning = message
				if message != "" {
					log.Printf("Push delivery retained for recovery: %s", message)
				}
			}
			select {
			case <-h.done.Done():
				return
			case <-timer.C:
			}
		}
	}()
}

func (h *Handler) notificationRuntime(ctx context.Context, command string) (value *j.Object, err error) {
	if command == "start" && h.servicesStopped.Load() {
		return nil, errors.New("Notification startup is paused while application shutdown completes")
	}
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	// Retained outcomes must reach the surviving host even when the source is
	// unavailable. Mirroring these facts does not initialize or repair storage.
	defer func() {
		if mirror := h.rememberNotification(ctx); mirror != nil {
			err = mirror
		}
	}()
	if _, err := h.sourceRoot(nil); err != nil {
		return nil, err
	}
	reply := h.conversations.NotificationRuntime(h.notificationConfig, command, h.notificationAuth)
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	value, _ = reply.Get("value").(*j.Object)
	return value, nil
}

func (h *Handler) notificationLifecycle(ctx context.Context, command string) *j.Object {
	if command == "stop" {
		h.conversations.StopNotifications()
	}
	value, err := h.notificationRuntime(ctx, command)
	if err == nil && command == "stop" {
		select {
		case <-h.conversations.StopNotifications():
			// Mirror settlement after the last accepted send, before acknowledging
			// the host's drain. Its private observation listener is still alive.
			err = h.rememberNotification(ctx)
			value.Set("done", true)
		case <-ctx.Done():
			err = ctx.Err()
		}
	}
	if err != nil {
		return j.New("error", err.Error(), "retryable", true, "next", j.New("domain", "notification-runtime", "command", command), "delay", 250)
	}
	return j.New("result", value)
}

func (h *Handler) closeNotifications() {
	stopped := h.conversations.CloseNotifications()
	if h.notificationDone == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	timer := time.NewTicker(250 * time.Millisecond)
	defer timer.Stop()
	for {
		// Continue retaining newly confirmed outcomes while local settlement is
		// blocked. Shutdown does not change the host's requested sender lifetime.
		if err := h.rememberNotification(ctx); err == nil {
			select {
			case <-stopped:
				return
			default:
			}
		}
		select {
		case <-ctx.Done():
			log.Printf("Notification shutdown reached its deadline; remaining delivery uses its existing recovery identity")
			return
		case <-timer.C:
		}
	}
}

// Background delivery changes only conversation observations. Do not copy the
// entire agenda and all session summaries on every supervisor tick.
func (h *Handler) rememberNotification(ctx context.Context) error {
	if h.effect == nil {
		return nil
	}
	h.mirrorMu.Lock()
	defer h.mirrorMu.Unlock()
	h.sourceMu.Lock()
	source := h.source
	h.sourceMu.Unlock()
	if source == nil {
		return nil
	}
	state := j.New("source", wireObject(source), "conversation", h.conversations.Checkpoint())
	encoded := string(j.Encode(state))
	if encoded == h.notificationMirrored {
		return nil
	}
	if _, err := h.callback(ctx, "domainObservations", h.defaultUser, state); err != nil {
		return err
	}
	h.notificationMirrored = encoded
	return nil
}

func (h *Handler) notificationAuthCall(ctx context.Context, op string, fields *j.Object) (any, error) {
	if h.notificationAuth == nil {
		return nil, errors.New("Notification authentication owner unavailable")
	}
	reply, err := h.notificationAuth(ctx, op, fields)
	if err != nil {
		return nil, err
	}
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return reply.Get("result"), nil
}

func (h *Handler) notificationQuery(fields *j.Object) (any, error) {
	value, err := h.conversationState("notification", fields)
	if err != nil {
		return nil, err
	}
	if problem, ok := value.(*j.Object); ok && problem.Has("problem") {
		return nil, failure{int(j.Number(problem.Get("status")).(float64)), stringValue(problem.Get("problem"))}
	}
	return value, nil
}

func (h *Handler) RemoveBrowserPush(ctx context.Context, user, cookieHeader string) error {
	cookie := auth.CookieValues(cookieHeader)[auth.AuthCookie]
	if cookie == "" {
		return nil
	}
	if err := h.restoreObservations(ctx); err != nil {
		return err
	}
	if _, err := h.sourceRoot(nil); err != nil {
		return err
	}
	_, err := h.notificationQuery(j.New("command", "remove", "directory", filepath.Join(h.root, "users", user), "logout", true, "cookie", cookie))
	if mirror := h.rememberObservations(ctx); mirror != nil {
		return mirror
	}
	return err
}

func notificationPath(path string) bool {
	return path == "/api/push/config" || path == "/api/push/subscriptions"
}

func (h *Handler) notificationRoute(r *http.Request, user string) (int, any, error) {
	switch r.Method + " " + r.URL.Path {
	case "GET /api/push/config":
		value, err := h.notificationRuntime(r.Context(), "config")
		config, _ := value.Get("config").(*j.Object)
		return 200, config.Copy().Merge(j.New("ready", value.Get("ready"))), err
	case "GET /api/push/subscriptions", "POST /api/push/subscriptions", "DELETE /api/push/subscriptions":
	default:
		return notFound()
	}
	fields := j.New("directory", filepath.Join(h.root, "users", user), "userId", user, "now", float64(conversationTime(r.Context()).UnixMilli()))
	cookies := auth.CookieValues(r.Header.Get("Cookie"))
	fields.Set("cookie", cookies[auth.AuthCookie])
	if cookie := cookies[auth.DeviceCookie]; cookie != "" {
		device, err := h.notificationAuthCall(r.Context(), "mobile", j.New("command", "verifyBinding", "input", j.New("cookie", cookie), "at", fields.Get("now")))
		if err != nil {
			return 0, nil, err
		}
		result, _ := device.(*j.Object)
		fields.Set("device", result.Get("value"))
	}
	if r.Method == "POST" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		profiles, err := h.notificationAuthCall(r.Context(), "profiles", nil)
		if err != nil {
			return 0, nil, err
		}
		paths := []any{}
		for _, profile := range profiles.([]any) {
			paths = append(paths, filepath.Join(h.root, "users", stringValue(profile.(*j.Object).Get("id"))))
		}
		fields.Merge(j.New("command", "register", "input", input, "profiles", paths, "chatDirectory", filepath.Join(h.root, "users", user, "chats")))
		value, err := h.notificationQuery(fields)
		if err != nil {
			return 0, nil, err
		}
		_, _ = h.notificationRuntime(r.Context(), "wake")
		row := value.(*j.Object)
		return 200, j.New("id", row.Get("id"), "binding", row.Get("binding")), nil
	}
	if r.Method == "DELETE" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		if _, ok := input.Get("id").(string); !ok {
			return 0, nil, failure{400, "Installation ID is required"}
		}
		if input.Has("userId") && input.Get("userId") != user {
			return 0, nil, failure{409, "The signed-in profile changed"}
		}
		binding, err := h.notificationQuery(fields.Copy().Merge(j.New("command", "binding")))
		if err != nil {
			return 0, nil, err
		}
		_, err = h.notificationQuery(fields.Merge(j.New("command", "remove", "id", input.Get("id"), "binding", binding.(*j.Object).Get("binding"))))
		return 200, j.New("ok", true), err
	}
	binding, err := h.notificationQuery(fields.Copy().Merge(j.New("command", "binding")))
	if err != nil {
		return 0, nil, err
	}
	rows, err := h.notificationQuery(fields.Copy().Merge(j.New("command", "subscriptions")))
	if err != nil {
		return 0, nil, err
	}
	devices := []any{}
	for _, value := range rows.([]any) {
		row := value.(*j.Object)
		if row.Get("id") == r.URL.Query().Get("id") && row.Has("deviceId") {
			device, err := h.notificationAuthCall(r.Context(), "deviceBinding", j.New("id", row.Get("deviceId")))
			if err != nil {
				return 0, nil, err
			}
			if device != nil {
				devices = append(devices, device)
			}
		}
	}
	active, err := h.notificationQuery(fields.Merge(j.New("command", "status", "id", r.URL.Query().Get("id"), "expectedBinding", r.URL.Query().Get("binding"), "binding", binding.(*j.Object).Get("binding"), "devices", devices)))
	return 200, j.New("active", active), err
}
