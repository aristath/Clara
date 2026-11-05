package core

import (
	"context"
	"net/http"
	"net/url"

	"github.com/aristath/Clara/packages/core/domains"
)

// Application composes the authoritative native owners with the remaining
// execution host. An attempted native operation never falls through to Node.
type Application struct {
	http.Handler
	authentication *AuthApplication
	domains        *domains.Handler
}

func NewApplication(root, appRoot, defaultUser, credential string, legacy *url.URL) *Application {
	authentication := NewAuthApplication(root, defaultUser, credential, legacy)
	domain := domains.New(root, appRoot, defaultUser, func(ctx context.Context, action, user string, args any) (any, error) {
		return CallLegacyEffect(ctx, legacy, credential, action, user, args)
	})
	remaining := NewLegacyHandler(legacy, credential)
	handler := authentication.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		identity, _ := IdentityFrom(r)
		r = r.WithContext(domains.WithConsumer(r.Context(), OwnerProcess(r)))
		if !domain.Serve(w, r, identity.UserID, IsOwnerRequest(r, credential)) {
			remaining.ServeHTTP(w, r)
		}
	}))
	return &Application{Handler: handler, authentication: authentication, domains: domain}
}

func (a *Application) Close() {
	a.domains.Close()
	a.authentication.Close()
}
