package domains

import (
	"context"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The M5.6 owner keeps physical playback and breathing coordination. Only tool
// arguments and raw outcomes cross that existing lifetime boundary.
func (h *Handler) beginSoundTool(ctx context.Context, q *j.Object) *j.Object {
	name := stringValue(q.Get("op"))
	effect := j.New("kind", "sound")
	switch name {
	case "sound_catalog":
		effect.Set("method", "catalog")
	case "stop_sfx":
		effect.Set("method", "stop")
	case "play_sfx":
		args := objectValue(q.Get("args"))
		sequence, err := h.toolString(args, "sequence", true)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		duration, err := h.toolString(args, "duration", false)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		effect.Merge(j.New("method", "play", "sequence", sequence))
		if args.Get("duration") != nil {
			effect.Set("duration", duration)
		}
		if context := objectValue(q.Get("context")); context.Has("messageId") {
			effect.Set("messageId", context.Get("messageId"))
		}
	}
	if err := h.configureSoundEffect(stringValue(q.Get("user")), effect); err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func soundToolResult(q, outcome *j.Object) *j.Object {
	switch objectValue(q.Get("toolInvocation")).Get("name") {
	case "stop_sfx":
		return j.New("result", j.New("ok", true, "text", "Stopped the current sound performance or temporary loop; the saved default breathing resumes."))
	case "sound_catalog":
		return j.New("result", j.New("ok", true, "text", "Available vocal sounds and presets. Pass exact names to play_sfx in sequence, for example \"sound-name pause-500ms another-sound\". Use oneOf(name-a,name-b) to choose one recording or preset at random for a step; use commas without spaces. Direct calls and their alternatives must use available names; saved presets may contain private components. A preset with loop:true starts temporary breathing playback when called alone, for 30s by default. Set duration, for example \"20s\", to override. A loop result confirms startup; a one-shot result confirms finished playback. Expiry fades back to saved default breathing; speech, a one-shot, a replacement loop or stop_sfx ends the temporary state sooner.", "data", outcome.Get("result")))
	default:
		value := outcome.Get("result")
		state := objectValue(value)
		text := "Sound performance finished on Clara's selected audio output."
		if state.Get("looping") == true {
			text = "Looping " + j.String(state.Get("name")) + " for " + j.String(state.Get("durationSeconds")) + "s unless replaced sooner; then the saved default breathing resumes."
			value = state.Without("playbackId")
		}
		return j.New("result", j.New("ok", true, "text", text, "data", value))
	}
}
