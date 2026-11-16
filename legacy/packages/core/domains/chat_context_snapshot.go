package domains

import (
	"context"
	"errors"
	"path/filepath"

	chatcontext "github.com/aristath/go-chat-context"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) sentContext(ctx context.Context, fields *j.Object) (any, error) {
	value, err := h.callback(ctx, "domainObservations", h.defaultUser, j.New("contextSnapshot", fields))
	return objectValue(value).Get("snapshot"), err
}

// Appending/finalizing new output keeps the historical request. Editing or
// removing any finalized source invalidates it, using the ordinary source key.
func (h *Handler) contextSnapshot(ctx context.Context, fields *j.Object) (any, error) {
	if fields.Get("command") == "invalidate" {
		current := map[float64]*j.Object{}
		for _, v := range values(fields.Get("current")) {
			message := objectValue(v)
			current[contextNumber(message.Get("id"))] = message
		}
		for _, v := range values(fields.Get("previous")) {
			message := objectValue(v)
			if message.Get("state") != "final" {
				continue
			}
			changed := current[contextNumber(message.Get("id"))]
			if changed == nil || chatcontext.CompactSource(message) != chatcontext.CompactSource(changed) {
				_, err := h.sentContext(ctx, fields.Copy().Merge(j.New("command", "remove")))
				return nil, err
			}
		}
		return nil, nil
	}
	switch fields.Get("command") {
	case "save", "read", "remove":
		return h.sentContext(ctx, fields)
	}
	return nil, errors.New("Unknown sent-context operation")
}

func (h *Handler) forgetSentContext(ctx context.Context, directory, session string) error {
	_, err := h.sentContext(ctx, j.New("command", "remove", "directory", filepath.Clean(directory), "sessionId", session))
	return err
}
