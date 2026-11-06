package core

import (
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	auth "github.com/aristath/go-auth"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

func obj(value any) *j.Object { object, _ := value.(*j.Object); return object }
func (a *AuthApplication) serveAuth(w http.ResponseWriter, r *http.Request, identity Identity) {
	method := r.Method
	if method == "HEAD" {
		method = "GET"
	}
	now := float64(a.clock().UnixMilli())
	route := method + " " + r.URL.Path
	if method == "POST" && strings.HasPrefix(r.URL.Path, "/api/mobile/devices/") && strings.HasSuffix(r.URL.Path, "/revoke") {
		id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/mobile/devices/"), "/revoke")
		if id != "" && !strings.Contains(id, "/") {
			route = "POST /api/mobile/devices/[id]/revoke"
		}
	}
	switch route {
	case "GET /api/auth/status":
		profiles, ok := a.call(w, r, "profiles", j.New(), 500)
		if !ok {
			return
		}
		var active any
		if identity.AuthenticatedUserID != "" {
			active = identity.AuthenticatedUserID
		}
		authJSON(w, 200, j.New("authenticated", active != nil, "canInspectSubconscious", identity.AuthenticatedUserID == a.defaultUser, "activeUserId", active, "users", profiles))
	case "POST /api/auth/login", "POST /api/users/active":
		if auth.CookieValues(requestHeader(r, "Cookie"))[auth.DeviceCookie] != "" {
			authError(w, 403, "Unpair this device and scan a new QR code to switch profiles")
			return
		}
		body, ok := readAuthObject(w, r, r.URL.Path == "/api/users/active")
		if !ok {
			return
		}
		user, ok := body.Get("userId").(string)
		if !ok {
			authError(w, 400, "userId is required")
			return
		}
		value, ok := a.call(w, r, "login", j.New("user", user, "pin", body.Get("pin"), "loginNow", now), 400)
		if !ok {
			return
		}
		result := obj(value)
		if result.Get("ok") != true {
			status := 401
			if result.Get("status") == "locked" {
				status = 423
			}
			authJSON(w, status, result)
			return
		}
		user = fmt.Sprint(result.Get("userId"))
		if _, ok = a.call(w, r, "ensureUserDir", j.New("user", user), 400); !ok {
			return
		}
		if err := a.seedSoul(r.Context(), user, true); err != nil {
			log.Printf("SOUL initialization deferred: %v", err)
		}
		cookies, err := a.owner.SessionCookies(user, float64(a.clock().UnixMilli()))
		if err == nil {
			err = a.remember(r.Context())
		}
		if err != nil {
			authError(w, 400, err.Error())
			return
		}
		for _, cookie := range cookies {
			w.Header().Add("Set-Cookie", cookie)
		}
		authJSON(w, 200, j.New("ok", true, "userId", user))
	case "POST /api/auth/logout":
		if _, err := CallLegacyEffect(r.Context(), a.legacy, a.credentialPath, "logoutPush", identity.UserID, j.New("cookie", requestHeader(r, "Cookie"))); err != nil {
			log.Print("Push subscription cleanup deferred; signed-out browser workers cannot display notifications")
		}
		if cookie := auth.CookieValues(requestHeader(r, "Cookie"))[auth.DeviceCookie]; cookie != "" {
			if _, ok := a.call(w, r, "mobile", j.New("command", "logout", "input", j.New("cookie", cookie), "at", now), 500); !ok {
				return
			}
		}
		w.Header().Add("Set-Cookie", auth.ClearDeviceCookie())
		for _, cookie := range auth.ClearBrowserCookies() {
			w.Header().Add("Set-Cookie", cookie)
		}
		authJSON(w, 200, j.New("ok", true))
	case "GET /api/users":
		profiles, ok := a.call(w, r, "profiles", j.New(), 500)
		if ok {
			authJSON(w, 200, j.New("users", profiles, "activeUserId", identity.UserID))
		}
	case "POST /api/users":
		body, ok := readAuthObject(w, r, true)
		if !ok {
			return
		}
		raw := body.Get("id")
		if raw == nil {
			raw = body.Get("label")
		}
		user, ok := raw.(string)
		if !ok {
			authError(w, 400, "id or label is required")
			return
		}
		user, err := auth.RequireUserID(user, "id or label")
		if err != nil {
			authError(w, 400, err.Error())
			return
		}
		if user == "clara" {
			authError(w, 400, "That user id is reserved for Clara's internal state")
			return
		}
		result, ok := a.call(w, r, "createProfile", j.New("user", user, "label", body.Get("label")), 500)
		if !ok {
			return
		}
		if _, ok = a.call(w, r, "ensureUserDir", j.New("user", user), 500); !ok {
			return
		}
		if err := a.seedSoul(r.Context(), user, false); err != nil {
			authError(w, 500, "Internal Server Error")
			return
		}
		authJSON(w, 201, result)
	case "GET /api/users/me":
		profile, ok := a.call(w, r, "details", j.New("user", identity.UserID), 500)
		if !ok {
			return
		}
		if profile == nil {
			authError(w, 404, "Unknown user")
			return
		}
		authJSON(w, 200, profile)
	case "PUT /api/users/me":
		body, ok := readAuthObject(w, r, false)
		if !ok {
			return
		}
		if body.Has("expectedUserId") && body.Get("expectedUserId") != identity.UserID {
			authError(w, 409, "Profile changed. Reload the profile before saving.")
			return
		}
		fields := j.New()
		for _, key := range []string{"label", "pin"} {
			if body.Has(key) {
				fields.Set(key, body.Get(key))
			}
		}
		reply := a.owner.Call("updateProfile", j.New("user", identity.UserID, "input", fields))
		if err := a.remember(r.Context()); err != nil {
			authError(w, 503, "Authentication observations are waiting for their execution host")
			return
		}
		if reply.Has("error") {
			status := 400
			if reply.Get("error") == "Unknown user" {
				status = 404
			}
			authError(w, status, fmt.Sprint(reply.Get("error")))
			return
		}
		authJSON(w, 200, reply.Get("result"))
	case "POST /api/mobile/challenge", "POST /api/mobile/authenticate":
		body, ok := readAuthObject(w, r, false)
		if !ok {
			return
		}
		command := "begin"
		if r.URL.Path == "/api/mobile/authenticate" {
			command = "finish"
		}
		result, ok := a.call(w, r, "mobile", j.New("command", command, "input", body, "at", now), 500)
		if !ok {
			return
		}
		value := obj(result).Get("value")
		if command == "finish" {
			user := obj(value).Get("userId")
			profiles, ok := a.call(w, r, "profiles", j.New(), 500)
			if !ok {
				return
			}
			exists := false
			for _, profile := range profiles.([]any) {
				if obj(profile).Get("id") == user {
					exists = true
					break
				}
			}
			if !exists {
				devices, ok := a.call(w, r, "listDevices", j.New("user", user), 500)
				if !ok {
					return
				}
				for _, device := range devices.([]any) {
					if _, ok := a.call(w, r, "revokeDevice", j.New("id", obj(device).Get("id")), 500); !ok {
						return
					}
				}
				authError(w, 401, "The paired profile is unavailable. Scan a new pairing code.")
				return
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		authJSON(w, 200, value)
	case "POST /api/mobile/session":
		data, err := io.ReadAll(r.Body)
		if err != nil {
			authError(w, 400, "Invalid browser handoff")
			return
		}
		data, _ = unicode.UTF8BOM.NewDecoder().Bytes(data)
		handoff := formValue(string(data), "handoff")
		result, ok := a.call(w, r, "mobile", j.New("command", "redeem", "input", j.New("handoff", handoff), "at", now), 500)
		if !ok {
			return
		}
		value := obj(obj(result).Get("value"))
		w.Header().Add("Set-Cookie", auth.DeviceCookie+"="+fmt.Sprint(value.Get("cookie"))+"; Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Strict")
		for _, cookie := range auth.ClearBrowserCookies() {
			w.Header().Add("Set-Cookie", cookie)
		}
		w.Header().Set("Location", "/app/chat")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(303)
	case "GET /api/mobile/devices":
		devices, ok := a.call(w, r, "listDevices", j.New("user", identity.UserID), 500)
		if ok {
			authJSON(w, 200, j.New("devices", devices))
		}
	case "POST /api/mobile/devices":
		devices, ok := a.call(w, r, "listDevices", j.New("user", identity.UserID), 500)
		if !ok {
			return
		}
		count := 0
		for _, device := range devices.([]any) {
			row := obj(device)
			if row.Get("revoked") == true {
				continue
			}
			if _, ok := a.call(w, r, "revokeDevice", j.New("id", row.Get("id")), 500); !ok {
				return
			}
			count++
		}
		authJSON(w, 200, j.New("revoked", count))
	case "GET /api/mobile/status", "GET /api/mobile/qr":
		state, err := CallLegacyEffect(r.Context(), a.legacy, a.credentialPath, "mobileState", identity.UserID, nil)
		if err != nil {
			authError(w, 503, "Remote web access is unavailable")
			return
		}
		if r.URL.Path == "/api/mobile/status" {
			authJSON(w, 200, state)
			return
		}
		host, _ := obj(state).Get("host").(string)
		if obj(state).Get("enabled") != true || host == "" {
			authError(w, 503, "Remote web access is unavailable")
			return
		}
		result, ok := a.call(w, r, "mobile", j.New("command", "issue", "input", j.New("userId", identity.UserID), "at", now), 500)
		if !ok {
			return
		}
		grant := obj(obj(result).Get("value"))
		payload := "clara://pair?url=" + url.QueryEscape("https://"+host) + "&token=" + url.QueryEscape(fmt.Sprint(grant.Get("token"))) + "&exp=" + decimal(grant.Get("expiresAt"))
		w.Header().Set("Cache-Control", "no-store")
		authJSON(w, 200, j.New("payload", payload))
	case "POST /api/mobile/devices/[id]/revoke":
		raw := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/mobile/devices/"), "/revoke")
		decoded, err := url.PathUnescape(raw)
		if err == nil {
			raw = decoded
		}
		id := j.IntegerString(raw)
		var device any
		if j.SafeInteger(id) {
			var ok bool
			device, ok = a.call(w, r, "getDevice", j.New("id", id), 500)
			if !ok {
				return
			}
		}
		if obj(device).Get("user") != identity.UserID {
			authError(w, 404, "Paired device not found")
			return
		}
		if _, ok := a.call(w, r, "revokeDevice", j.New("id", id), 500); !ok {
			return
		}
		authJSON(w, 200, j.New("ok", true, "id", id))
		return
	default:
		authError(w, 404, "Not found")
	}
}

// Keep numeric QR expiry decimal like JavaScript's String(number), rather than
// fmt's scientific notation for current millisecond timestamps.
func decimal(value any) string {
	if n, ok := value.(float64); ok {
		return strconv.FormatFloat(n, 'f', -1, 64)
	}
	return fmt.Sprint(value)
}

// URLSearchParams accepts semicolons and keeps the first duplicate field. Go's
// ParseQuery rejects a semicolon-bearing field and can select a later handoff.
func formValue(raw, name string) string {
	decode := func(value string) string {
		value = strings.ReplaceAll(value, "+", " ")
		value = uriEscapes.ReplaceAllStringFunc(value, func(chunk string) string { decoded, _ := url.PathUnescape(chunk); return decoded })
		decoded, _ := unicode.UTF8.NewDecoder().String(value)
		return decoded
	}
	for _, field := range strings.Split(raw, "&") {
		key, value, _ := strings.Cut(field, "=")
		if decode(key) == name {
			return decode(value)
		}
	}
	return ""
}
