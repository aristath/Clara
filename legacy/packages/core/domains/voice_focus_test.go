package domains

import (
	"context"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestVoiceFocusPreservesOwnerPauseSequenceAndAcceptedReceipt(t *testing.T) {
	p := NewExecutionProvider(t.TempDir(), nil)
	t.Cleanup(func() { _ = p.Close(context.Background()) })
	set := func(user, client, session string, sequence float64, claim bool) *j.Object {
		return p.focusVoice(user, j.New("op", "set", "clientId", client, "sessionId", session, "mode", "wake", "sequence", sequence, "claim", claim))
	}
	if set("user-1", "visible", "chat", 1, true).Get("accepted") != true {
		t.Fatal("visible client did not obtain focus")
	}
	p.focusVoice("user-1", j.New("clientId", "visible", "sessionId", "chat", "sequence", float64(2), "mode", "wake", "paused", true, "callId", "pause-request"))
	if set("user-1", "visible", "chat", 3, false).Get("accepted") != true || p.voiceFocus.Get("paused") != true {
		t.Fatal("a heartbeat discarded manual pause")
	}
	for _, request := range []struct{ user, client string }{{"user-1", "hidden"}, {"user-2", "visible"}} {
		if set(request.user, request.client, "another", 1, false).Get("accepted") != false {
			t.Fatal("another profile or hidden client stole focus")
		}
		if p.focusVoice(request.user, j.New("clientId", request.client, "sessionId", nil)).Get("accepted") != false {
			t.Fatal("another profile or client released the selected microphone")
		}
	}
	if set("user-1", "visible", "chat", 2, true).Get("accepted") != false {
		t.Fatal("stale focus update was admitted")
	}
	request := j.New("clientId", "visible", "sessionId", "chat", "mode", "wake", "sequence", float64(4), "callId", "original-renewal")
	if p.focusVoice("user-1", request).Get("accepted") != true {
		t.Fatal("renewal failed")
	}
	expires := p.voiceFocus.Get("expiresAt")
	if p.focusVoice("user-1", request).Get("accepted") != true || p.voiceFocus.Get("expiresAt") != expires {
		t.Fatal("lost acknowledgement replay extended or rejected the original accepted lease")
	}
	if set("user-1", "visible", "chat", 4, false).Get("accepted") != false {
		t.Fatal("a separate duplicate browser request reused an accepted receipt")
	}
	p.voiceFocus.Set("expiresAt", float64(time.Now().Add(-time.Millisecond).UnixMilli()))
	if objectValue(p.focusVoice("user-1", j.New("op", "get")).Get("focus")) != nil {
		t.Fatal("expired focus remained usable")
	}
	if set("user-1", "visible", "chat", 5, false).Get("accepted") != true || p.voiceFocus.Get("paused") != false {
		t.Fatal("a fresh lease inherited an expired manual pause")
	}
}

func TestVoiceFocusClaimReplacesTargetButDisabledChatsCannotStealIt(t *testing.T) {
	p := NewExecutionProvider(t.TempDir(), nil)
	t.Cleanup(func() { _ = p.Close(context.Background()) })
	p.focusVoice("user-1", j.New("clientId", "a", "sessionId", "first", "mode", "wake", "sequence", float64(1)))
	if p.focusVoice("user-1", j.New("clientId", "b", "sessionId", "disabled", "mode", "disabled", "claim", true, "sequence", float64(1))).Get("accepted") != false || p.voiceFocus.Get("sessionId") != "first" {
		t.Fatal("opening a disabled chat stole focus")
	}
	if p.focusVoice("user-1", j.New("clientId", "b", "sessionId", "second", "mode", "always-on", "claim", true, "sequence", float64(2))).Get("accepted") != true || p.voiceFocus.Get("sessionId") != "second" {
		t.Fatal("explicit visible claim did not transfer focus")
	}
	if p.focusVoice("user-1", j.New("clientId", "b", "sessionId", nil, "expectedSequence", float64(1))).Get("accepted") != false {
		t.Fatal("an obsolete close released a newer lease")
	}
}
