package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	auth "github.com/aristath/go-auth"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

type AuthApplication struct {
	owner                       *auth.Owner
	clock                       func() time.Time
	defaultUser, credentialPath string
	legacy                      *url.URL
	execution                   *url.URL
	restoreMu                   sync.Mutex
	restored                    bool
	mirrorMu                    sync.Mutex
	mirrored                    string
	seedMu                      sync.Mutex
	seeds                       map[string]*time.Timer
	ctx                         context.Context
	cancel                      context.CancelFunc
	logoutPush                  func(context.Context, string, string) error
	mobile                      *mobileAccess
}

func NewAuthApplication(root, defaultUser, credentialPath string, legacy, execution *url.URL) *AuthApplication {
	defaultUser = auth.SanitizeUserID(defaultUser)
	ctx, cancel := context.WithCancel(context.Background())
	a := &AuthApplication{owner: auth.NewOwner(root, defaultUser), clock: time.Now, defaultUser: defaultUser, credentialPath: credentialPath, legacy: legacy, execution: execution, ctx: ctx, cancel: cancel, seeds: map[string]*time.Timer{}}
	a.mobile = &mobileAccess{auth: a, root: root}
	return a
}
func (a *AuthApplication) Close() {
	a.cancel()
	a.mobile.close()
	a.seedMu.Lock()
	for _, timer := range a.seeds {
		timer.Stop()
	}
	a.seedMu.Unlock()
	a.owner.Close()
}
func authJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(j.Encode(value))
}
func authError(w http.ResponseWriter, status int, message string) {
	authJSON(w, status, j.New("message", message))
}
func publicAPI(path string) bool {
	switch path {
	case "/api/auth/status", "/api/auth/login", "/api/auth/logout", "/api/users/active", "/api/display/open", "/api/display/gallery", "/api/mobile/challenge", "/api/mobile/authenticate", "/api/mobile/session":
		return true
	}
	return false
}
func localInternalAPI(path string) bool {
	return path == "/api/playbook-queue" || strings.HasPrefix(path, "/api/memory/") || path == "/api/chat/media"
}
func serviceToken(request *http.Request, credential string) bool {
	expected := ServiceAuthToken(credential)
	matches := func(value string) bool { return expected != "" && equalToken(j.Trim(value), expected) }
	if matches(requestHeader(request, "X-Clara-Service-Token")) {
		return true
	}
	fields := strings.FieldsFunc(requestHeader(request, "Authorization"), func(r rune) bool { return j.Trim(string(r)) == "" })
	return len(fields) >= 2 && strings.EqualFold(fields[0], "bearer") && matches(fields[1])
}
func (a *AuthApplication) identity(request *http.Request) Identity {
	identity := Identity{UserID: a.defaultUser, AuthenticatedUserID: a.owner.BrowserUser(requestHeader(request, "Cookie"), float64(a.clock().UnixMilli()))}
	peer, _, _ := net.SplitHostPort(request.RemoteAddr)
	identity.LocalService = net.ParseIP(peer).IsLoopback()
	needsAuth := strings.HasPrefix(request.URL.Path, "/api/") && !publicAPI(request.URL.Path)
	identity.ServiceAuthenticated = needsAuth && (serviceToken(request, a.credentialPath) || (localInternalAPI(request.URL.Path) && identity.LocalService))
	if identity.AuthenticatedUserID != "" {
		identity.UserID = identity.AuthenticatedUserID
	} else if identity.ServiceAuthenticated {
		if user := j.Trim(requestHeader(request, "X-Clara-Service-User")); user != "" {
			identity.UserID = auth.SanitizeUserID(user)
		}
	}
	return identity
}
func authPath(path string) bool {
	return path == "/api/users" || strings.HasPrefix(path, "/api/users/") || strings.HasPrefix(path, "/api/auth/") || strings.HasPrefix(path, "/api/mobile/")
}
func socketPath(path string) bool {
	return path == "/api/live/ws" || path == "/api/terminal/ws" || path == "/api/desktop/ws"
}
func (a *AuthApplication) Handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = applicationRequest(r)
		if strings.HasPrefix(r.URL.Path, "/_clara/") {
			if !IsOwnerRequest(r, a.credentialPath) {
				authError(w, 403, "Private owner request required")
				return
			}
			if r.URL.Path == "/_clara/auth" {
				a.ownerHTTP(w, r)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		upgrade := r.Header.Get("Upgrade") != ""
		if upgrade {
			if !socketPath(r.URL.Path) {
				rejectSocket(w, 404)
				return
			}
			if status := socketOriginStatus(requestHeader(r, "Origin"), r.Host); status != 200 {
				rejectSocket(w, status)
				return
			}
		}
		// Match the predecessor's body admission before authentication/cookie writes.
		if !upgrade && r.URL.Path != "/api/chat/attachments" && (r.Method == "POST" || r.Method == "PUT" || r.Method == "PATCH" || r.Method == "DELETE") {
			limit := int64(50 * 1024 * 1024)
			if strings.HasPrefix(r.URL.Path, "/api/mobile/") {
				limit = 4096
			}
			if r.ContentLength > limit {
				authError(w, 413, "Payload Too Large")
				return
			}
			data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
			if err != nil {
				var tooLarge *http.MaxBytesError
				if errors.As(err, &tooLarge) {
					authError(w, 413, "Payload Too Large")
				} else {
					authError(w, 400, "Invalid request body")
				}
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(data))
		}
		// A surviving Node execution host carries opaque observations across a Go
		// restart. Restore them before any public request can initialize records.
		if err := a.restore(r.Context()); err != nil {
			authError(w, 503, "Authentication is waiting for its execution host")
			return
		}
		identity := a.identity(r)
		if err := a.remember(r.Context()); err != nil {
			authError(w, 503, "Authentication observations are waiting for their execution host")
			return
		}
		if upgrade {
			if identity.AuthenticatedUserID == "" {
				rejectSocket(w, 401)
				return
			}
			if r.URL.Path == "/api/terminal/ws" || r.URL.Path == "/api/desktop/ws" {
				if expected := r.URL.Query().Get("expectedUser"); expected != "" && expected != identity.AuthenticatedUserID {
					rejectSocket(w, 409)
					return
				}
			}
		} else if strings.HasPrefix(r.URL.Path, "/api/") && !publicAPI(r.URL.Path) && identity.AuthenticatedUserID == "" && !identity.ServiceAuthenticated {
			authError(w, 401, "Login required")
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") && !publicAPI(r.URL.Path) {
			if expected := requestHeader(r, "X-Clara-Expected-User"); expected != "" && expected != identity.UserID {
				authError(w, 409, "Profile changed. Refresh this page before continuing.")
				return
			}
		}
		if identity.AuthenticatedUserID != "" && !upgrade {
			w.Header().Add("Set-Cookie", auth.UserSelectionCookie(identity.UserID))
		}
		r = withIdentity(r, identity)
		if authPath(r.URL.Path) {
			a.serveAuth(w, r, identity)
			return
		}
		next.ServeHTTP(w, r)
	})
}
func readAuthObject(w http.ResponseWriter, r *http.Request, optional bool) (*j.Object, bool) {
	data, err := io.ReadAll(r.Body)
	if err != nil {
		authError(w, 400, "Invalid JSON")
		return nil, false
	}
	// Fetch's body reader replaces malformed UTF-8 and strips a leading BOM.
	data, _ = unicode.UTF8BOM.NewDecoder().Bytes(data)
	if optional && j.Trim(string(data)) == "" {
		return j.New(), true
	}
	value, err := j.Decode(data)
	if err != nil {
		authError(w, 400, "Invalid JSON")
		return nil, false
	}
	object, ok := value.(*j.Object)
	if !ok || object == nil {
		authError(w, 400, "JSON body must be an object")
		return nil, false
	}
	return object, true
}
func (a *AuthApplication) call(w http.ResponseWriter, r *http.Request, op string, args *j.Object, status int) (any, bool) {
	reply := a.owner.Call(op, args)
	if err := a.remember(r.Context()); err != nil {
		authError(w, 503, "Authentication observations are waiting for their execution host")
		return nil, false
	}
	if reply.Has("error") {
		if native, ok := reply.Get("status").(float64); ok {
			status = int(native)
		}
		message := fmt.Sprint(reply.Get("error"))
		if status == 500 {
			log.Print(message)
			message = "Internal Server Error"
		}
		authError(w, status, message)
		return nil, false
	}
	return reply.Get("result"), true
}
func (a *AuthApplication) ownerHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		authError(w, 404, "Not found")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 50*1024*1024)
	q, ok := readAuthObject(w, r, false)
	if !ok {
		return
	}
	op, _ := q.Get("op").(string)
	switch op {
	case "observe":
		authJSON(w, 200, j.New("value", j.New("state", a.owner.Observe(obj(q.Get("state"))), "result", nil)))
	case "profiles", "details":
		authJSON(w, 200, j.New("value", a.owner.Call(op, q)))
	case "browserUser":
		a.owner.Observe(obj(q.Get("state")))
		user := a.owner.BrowserUser(fmt.Sprint(q.Get("cookie")), float64(a.clock().UnixMilli()))
		authJSON(w, 200, j.New("value", j.New("result", user, "state", a.owner.Observe(nil))))
	default:
		authError(w, 400, "Unknown authentication operation")
	}
}

func (a *AuthApplication) restore(ctx context.Context) error {
	a.restoreMu.Lock()
	defer a.restoreMu.Unlock()
	if a.restored {
		return nil
	}
	value, err := CallLegacyEffect(ctx, a.execution, a.credentialPath, "authObservations", a.defaultUser, nil)
	if err != nil {
		return err
	}
	if err := a.mobile.observe(obj(obj(value).Get("mobileSource"))); err != nil {
		return err
	}
	a.mirrored = string(j.Encode(a.owner.Observe(obj(value)).Merge(j.New("mobileSource", a.mobile.observations()))))
	a.restored = true
	return nil
}

// Publish only changed opaque guards to the surviving host before acknowledging
// public work. This is not another auth evaluator or persistent record format.
func (a *AuthApplication) remember(ctx context.Context) error {
	a.mirrorMu.Lock()
	defer a.mirrorMu.Unlock()
	state := a.owner.Observe(nil).Merge(j.New("mobileSource", a.mobile.observations()))
	encoded := string(j.Encode(state))
	if encoded == a.mirrored {
		return nil
	}
	if _, err := CallLegacyEffect(ctx, a.execution, a.credentialPath, "authObservations", a.defaultUser, j.New("state", state)); err != nil {
		return err
	}
	a.mirrored = encoded
	return nil
}

func (a *AuthApplication) seedSoul(ctx context.Context, user string, deferred bool) error {
	_, err := CallLegacyEffect(ctx, a.legacy, a.credentialPath, "seedSoul", user, j.New("deferredOK", deferred))
	if err != nil {
		a.deferSeed(user)
	}
	return err
}

// Seeding is idempotent at the existing identity owner. Only retry this local
// initialization; arbitrary accepted effects never enter this retry path.
func (a *AuthApplication) deferSeed(user string) {
	a.seedMu.Lock()
	defer a.seedMu.Unlock()
	if a.ctx.Err() != nil || a.seeds[user] != nil {
		return
	}
	a.seeds[user] = time.AfterFunc(250*time.Millisecond, func() {
		_, err := CallLegacyEffect(a.ctx, a.legacy, a.credentialPath, "seedSoul", user, j.New("deferredOK", true))
		a.seedMu.Lock()
		delete(a.seeds, user)
		a.seedMu.Unlock()
		if err != nil {
			a.deferSeed(user)
		}
	})
}

// Match the browser URL host comparison: case and default/zero-padded ports are
// normalized on the Origin side, while the request Host remains unchanged.
func socketOriginStatus(raw, host string) int {
	if raw == "" {
		return 403
	}
	origin, err := url.Parse(raw)
	if err != nil || origin.Scheme == "" {
		return 400
	}
	if origin.Scheme != "http" && origin.Scheme != "https" {
		return 403
	}
	name := strings.ToLower(origin.Hostname())
	if name == "" {
		return 400
	}
	normalized := name
	if strings.Contains(name, ":") {
		normalized = "[" + name + "]"
	}
	if port := origin.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 0 || n > 65535 {
			return 400
		}
		if !(origin.Scheme == "http" && n == 80 || origin.Scheme == "https" && n == 443) {
			normalized = net.JoinHostPort(name, strconv.Itoa(n))
		}
	}
	if normalized != host {
		return 403
	}
	return 200
}
func rejectSocket(w http.ResponseWriter, status int) {
	w.Header().Set("Connection", "close")
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(status)
}
