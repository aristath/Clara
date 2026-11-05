package core

import (
	"net/http/httptest"
	"testing"
)

func TestTCPNeverGrantsOwnerAuthority(t *testing.T) {
	path := credential(t)
	for _, peer := range []string{"127.0.0.1:8000", "[::1]:8000", "[::ffff:127.0.0.1]:8000", "192.0.2.1:8000"} {
		r := httptest.NewRequest("POST", "http://public/_clara/auth", nil)
		r.RemoteAddr = peer
		r.Header.Set(ProxyTokenHeader, "fixture-key")
		r.Header.Set(ProxyOwnerHeader, "1")
		r.Header.Set("X-Forwarded-For", "127.0.0.1")
		if IsOwnerRequest(r, path) {
			t.Fatalf("TCP acquired private authority: %s", peer)
		}
	}
}
func TestRequestIdentityIsAbsentUntilResolved(t *testing.T) {
	r := httptest.NewRequest("GET", "http://public/api/settings", nil)
	r.Header.Set("X-Clara-Proxy-Identity", `{"userId":"user-1"}`)
	if _, ok := IdentityFrom(r); ok {
		t.Fatal("raw client header became trusted identity")
	}
	identity := Identity{UserID: "user-2", AuthenticatedUserID: "user-2"}
	if got, ok := IdentityFrom(withIdentity(r, identity)); !ok || got != identity {
		t.Fatal(got, ok)
	}
}
