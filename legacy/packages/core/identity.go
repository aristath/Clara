package core

import (
	"context"
	"crypto/subtle"
	"net/http"
	"strings"
)

// Identity is resolved by the public application's authentication middleware.
// Domain handlers consume it without initializing another auth/profile store.
type Identity struct {
	UserID               string `json:"userId"`
	AuthenticatedUserID  string `json:"authenticatedUserId"`
	ServiceAuthenticated bool   `json:"serviceAuthenticated"`
	LocalService         bool   `json:"localService"`
}

const ProxyOwnerHeader = "X-Clara-Proxy-Owner"

type identityKey struct{}

func IdentityFrom(r *http.Request) (Identity, bool) {
	identity, ok := r.Context().Value(identityKey{}).(Identity)
	return identity, ok
}
func withIdentity(r *http.Request, identity Identity) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), identityKey{}, identity))
}

// IsOwnerRequest protects the small data-only interfaces used by the remaining
// Node and native execution owners. Public service authentication is independent.
func IsOwnerRequest(r *http.Request, _ string) bool {
	return r.Context().Value(ownerTransportKey{}) == true && r.Header.Get(ProxyOwnerHeader) == "1"
}

func equalToken(candidate, expected string) bool {
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(expected)) == 1
}

// Node's incoming fields are Latin-1 byte strings. Interpret those same values
// for application decisions without changing the original bytes sent upstream.
func requestHeader(r *http.Request, name string) string {
	raw := r.Header.Get(name)
	var value strings.Builder
	for i := 0; i < len(raw); i++ {
		value.WriteRune(rune(raw[i]))
	}
	return value.String()
}
