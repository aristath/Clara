package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	j "github.com/aristath/go-storage/jsonvalue"
)

const (
	AuthCookie     = "clara_auth"
	UserCookie     = "clara_user"
	DeviceCookie   = "__Host-clara_device"
	SessionSeconds = 60 * 60 * 24 * 365
)

// CookieValues preserves the predecessor's last-value-wins and URI decoding.
// net/http's first-value Cookie lookup has different behavior for duplicate names.
func CookieValues(header string) map[string]string {
	values := map[string]string{}
	for _, part := range strings.Split(header, ";") {
		name, value, ok := strings.Cut(part, "=")
		name = j.Trim(name)
		if !ok || name == "" {
			continue
		}
		value = j.Trim(value)
		if decoded, err := url.PathUnescape(value); err == nil && utf8.ValidString(decoded) {
			value = decoded
		}
		values[name] = value
	}
	return values
}
func sessionMAC(secret, payload string) string {
	h := hmac.New(sha256.New, []byte(j.UTF8(secret)))
	h.Write([]byte(j.UTF8(payload)))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
}
func (o *Owner) sessionSecret() (string, error) {
	reply := o.Call("secret", j.New())
	if reply.Has("error") {
		return "", fmt.Errorf("%s", text(reply.Get("error")))
	}
	return text(reply.Get("result")), nil
}
func UserSelectionCookie(user string) string {
	return UserCookie + "=" + user + "; Max-Age=" + strconv.Itoa(SessionSeconds) + "; Path=/; HttpOnly; SameSite=Lax"
}
func ClearBrowserCookies() []string {
	suffix := "=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/"
	return []string{AuthCookie + suffix, UserCookie + suffix}
}
func ClearDeviceCookie() string {
	return DeviceCookie + "=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/"
}
func (o *Owner) SessionCookies(user string, now float64) ([]string, error) {
	secret, err := o.sessionSecret()
	if err != nil {
		return nil, err
	}
	expiry := strconv.FormatFloat(now+SessionSeconds*1000, 'f', -1, 64)
	payload := user + "." + expiry + "." + token(16)
	return []string{AuthCookie + "=" + payload + "." + sessionMAC(secret, payload) + "; Max-Age=" + strconv.Itoa(SessionSeconds) + "; Path=/; HttpOnly; SameSite=Lax", UserSelectionCookie(user)}, nil
}

// BrowserUser never lets damaged browser state break independent service or
// public requests. A device cookie takes precedence even when it is invalid.
func (o *Owner) BrowserUser(header string, now float64) string {
	cookies := CookieValues(header)
	var user string
	if cookie := cookies[DeviceCookie]; cookie != "" {
		reply := o.Call("mobile", j.New("command", "verify", "input", j.New("cookie", cookie), "at", now))
		if reply.Has("error") {
			return ""
		}
		user = text(object(object(reply.Get("result")).Get("value")).Get("user"))
	} else {
		parts := strings.Split(cookies[AuthCookie], ".")
		if len(parts) < 4 || parts[0] == "" || parts[1] == "" || parts[2] == "" || parts[3] == "" {
			return ""
		}
		user = parts[0]
		if cleanUser(user) != user {
			return ""
		}
		expires := j.IntegerString(parts[1])
		if !j.SafeInteger(expires) || number(expires) <= now {
			return ""
		}
		secret, err := o.sessionSecret()
		if err != nil {
			return ""
		}
		payload := user + "." + strconv.FormatFloat(number(expires), 'f', -1, 64) + "." + parts[2]
		if !hmac.Equal([]byte(parts[3]), []byte(sessionMAC(secret, payload))) {
			return ""
		}
	}
	if user == "" {
		return ""
	}
	reply := o.Call("details", j.New("user", user))
	if reply.Has("error") || reply.Get("result") == nil {
		return ""
	}
	return user
}
