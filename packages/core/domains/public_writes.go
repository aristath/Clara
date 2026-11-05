package domains

import (
	"context"
	"crypto/rand"
	"os"

	identity "github.com/aristath/go-identity"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Keep the prepared continuation with the surviving execution host before any
// publication. It is opaque caller state, just like existing private writes;
// the native owner and canonical records remain the only mutation authority.
func (h *Handler) rememberPublicWrite(ctx context.Context, user string, pending *j.Object) error {
	if h.effect == nil {
		return nil
	}
	source, err := h.sourceRoot(nil)
	if err != nil {
		return err
	}
	pending.Set("public", true)
	pending.Set("consumer", storage.WriterIdentity(os.Getpid()))
	pending.Set("recovering", true)
	pending.Set("source", wireObject(source))
	_, err = h.callback(context.WithoutCancel(ctx), "domainObservations", user, j.New("pending", pending))
	return err
}

func (h *Handler) forgetPublicWrite(ctx context.Context, user, id string) error {
	if h.effect == nil {
		return nil
	}
	_, err := h.callback(context.WithoutCancel(ctx), "domainObservations", user, j.New("settled", id))
	return err
}

func (h *Handler) mutateIdentity(ctx context.Context, q identity.Request, mutations []identity.Request) identity.Reply {
	id := rand.Text()
	retained := false
	reply := h.identity.Mutate(q, mutations, func(plans []*identity.Plan) error {
		pending := j.New("domain", "identity", "op", "publish", "user", q.User, "callId", id, "plans", wirePlans(plans))
		err := h.rememberPublicWrite(ctx, q.User, pending)
		retained = retained || err == nil
		return err
	})
	if retained {
		if err := h.forgetPublicWrite(ctx, q.User, id); err != nil && reply.Error == "" {
			reply.Error = err.Error()
		}
	}
	return reply
}

func wirePlans(plans []*identity.Plan) []any {
	values := make([]any, len(plans))
	for i, plan := range plans {
		values[i] = wireObject(plan)
	}
	return values
}
