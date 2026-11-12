package core

import (
	"net/http/httptest"

	"strings"
	"testing"
)

func TestNormalizedPathsCannotBypassAdmissionOrReachOwnerCallbacks(t *testing.T) {
	_, handler := authFixture(t)
	for _, path := range []string{"/x/../api/sessions", "/x/%2e%2e/api/sessions"} {
		if response := nativeRequest(handler, "GET", path, "", ""); response.Code != 401 {
			t.Fatal("normalized protected path admitted", path, response.Code)
		}
	}
	for _, path := range []string{"/x/../_clara/effects", "/x/%2e%2e/_clara/effects"} {
		if response := nativeRequest(handler, "POST", path, `{"action":"seedSoul","userId":"user-1"}`, ""); response.Code != 403 {
			t.Fatal("normalized private callback admitted", path, response.Code)
		}
	}
	request := httptest.NewRequest("POST", "http://public/x/../_clara/effects", strings.NewReader("{}"))
	request.Header.Set(ProxyOwnerHeader, "1")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != 403 {
		t.Fatal("A forged public owner marker bypassed admission", response.Code)
	}
}
