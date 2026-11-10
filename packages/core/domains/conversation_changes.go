package domains

import (
	"context"
	"crypto/sha256"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) conversationChanged(ctx context.Context, user string, args *j.Object) error {
	if err := h.rememberObservations(ctx); err != nil {
		return err
	}
	fields, result := objectValue(args.Get("fields")), objectValue(args.Get("result"))
	if result.Get("clearCaches") == true || result.Get("invalidateContext") == true {
		if err := h.forgetSentContext(ctx, stringValue(fields.Get("directory")), stringValue(fields.Get("sessionId"))); err != nil {
			return err
		}
	}
	if fields.Get("updateReadState") != false {
		for _, session := range values(result.Get("finalized")) {
			h.queueChatRecall(user, stringValue(fields.Get("directory")), stringValue(session))
		}
		// Local publication retries add recovery metadata to the same accepted
		// mutation. Its automation event must keep the original identity.
		publication := fmt.Sprintf("conversation:%x", sha256.Sum256(j.Encode(args.Copy().Merge(j.New("fields", fields.Without("recovering"))))))
		for _, session := range values(result.Get("readUpdated")) {
			if err := h.publishConversationRead(ctx, user, stringValue(session), publication+":"+stringValue(session)); err != nil {
				return err
			}
		}
		// Listening/focus settings still have an explicit physical reconciliation
		// below their native mutation. Privacy and deletion also invalidate a
		// selected voice target; notify that remaining owner without waiting on it.
		if fields.Get("command") == "privacy" || fields.Get("command") == "delete" {
			h.wakeVoiceListener()
		}
	}
	h.wakeChatQueue(stringValue(fields.Get("directory")))
	h.wakeThinking()
	return nil
}

func (h *Handler) conversationReadChanged(ctx context.Context, user, session string) error {
	return h.publishConversationRead(ctx, user, session, "")
}

func (h *Handler) publishConversationRead(ctx context.Context, user, session, publicationID string) error {
	h.activity.mu.Lock()
	envelope := h.activity.emitLocked(j.New("type", "chat.read-state.updated", "userId", user, "sessionId", session), true)
	if publicationID != "" {
		envelope.Set("publicationId", user+":"+publicationID)
	}
	h.activity.mu.Unlock()
	return h.activity.delivered(ctx, envelope)
}

// The remaining Node voice owner reconciles CURRENT focus, so coalesce wakes.
// A stalled observer holds at most one notification and no native mutation.
func (h *Handler) wakeVoiceListener() {
	if h.effect == nil || h.done.Err() != nil {
		return
	}
	h.voiceMu.Lock()
	if h.voiceWake == nil {
		h.voiceWake = make(chan struct{}, 1)
		go func(wake <-chan struct{}) {
			for {
				select {
				case <-h.done.Done():
					return
				case <-wake:
					if h.done.Err() == nil {
						_, _ = h.effect(h.done, "conversationVoice", h.defaultUser, nil)
					}
				}
			}
		}(h.voiceWake)
	}
	select {
	case h.voiceWake <- struct{}{}:
	default:
	}
	h.voiceMu.Unlock()
}
