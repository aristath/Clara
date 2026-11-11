package domains

import (
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

const voiceFocusTTL = 15 * time.Second

// The microphone lease belongs to the retained physical lifetime. Replacing
// Core cannot silently clear focus, extend it or grant another browser ownership.
func (p *ExecutionProvider) focusVoice(user string, q *j.Object) *j.Object {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := float64(time.Now().UnixMilli())
	if contextNumber(p.voiceFocus.Get("expiresAt")) <= now {
		p.voiceFocus = nil
	}
	if q.Get("op") == "get" {
		return j.New("focus", j.Clone(p.voiceFocus))
	}
	if p.voiceSequences == nil {
		p.voiceSequences = j.New()
	}
	client := stringValue(q.Get("clientId"))
	sequence := contextNumber(q.Get("sequence"))
	key := user + ":" + client
	if sequence > 0 {
		previous := objectValue(p.voiceSequences.Get(key))
		if sequence == contextNumber(previous.Get("sequence")) && truthy(q.Get("callId")) && previous.Get("callId") == q.Get("callId") {
			return j.New("accepted", previous.Get("accepted"))
		}
		if sequence <= contextNumber(previous.Get("sequence")) {
			return j.New("accepted", false)
		}
	}
	reply := func(accepted bool) *j.Object {
		if sequence > 0 {
			p.voiceSequences.Del(key)
			p.voiceSequences.Set(key, j.New("sequence", sequence, "callId", q.Get("callId"), "accepted", accepted))
			if len(p.voiceSequences.Keys()) > 256 {
				p.voiceSequences.Del(p.voiceSequences.Keys()[0])
			}
		}
		return j.New("accepted", accepted)
	}
	// A long-disconnected preparation must not reclaim the microphone after its
	// original presence window. Exact accepted retries above remain observations.
	if q.Has("createdAt") && now-contextNumber(q.Get("createdAt")) > float64(voiceFocusTTL/time.Millisecond) {
		return reply(false)
	}
	owned := p.voiceFocus.Get("userId") == user && p.voiceFocus.Get("clientId") == client
	if q.Get("sessionId") == nil {
		if !owned {
			return reply(false)
		}
		if q.Has("expectedSequence") && q.Get("expectedSequence") != p.voiceFocus.Get("sequence") {
			return reply(false)
		}
		p.voiceFocus = nil
		return reply(true)
	}
	if q.Get("mode") != "wake" && q.Get("mode") != "always-on" {
		return reply(false)
	}
	if contextNumber(p.voiceFocus.Get("expiresAt")) > now && !owned && q.Get("claim") != true {
		return reply(false)
	}
	paused := q.Get("paused")
	if paused == nil {
		paused = owned && p.voiceFocus.Get("sessionId") == q.Get("sessionId") && p.voiceFocus.Get("paused") == true
	}
	p.voiceFocus = j.New("userId", user, "clientId", client, "sessionId", q.Get("sessionId"), "paused", paused, "sequence", q.Get("sequence"), "expiresAt", now+float64(voiceFocusTTL/time.Millisecond))
	return reply(true)
}
