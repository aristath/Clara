package domains

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The phone API and tools share preparation. Remaining phone HTTP calls use the
// M5.7 host; speech preparation and PCM transport belong to the native executor.
func (h *Handler) displayApplication(ctx context.Context, user string, q *j.Object) *j.Object {
	switch q.Get("op") {
	case "chat-available":
		failure := h.publicDisplayChat(stringValue(q.Get("id")))
		if failure != nil && (failure.Get("storage") == true || stringValue(failure.Get("historyError")) != "") {
			return failure.Copy().Merge(j.New("next", q, "delay", 250, "retryable", true))
		}
		return j.New("result", failure == nil, "conversation", h.conversations.Checkpoint(), "sessionSummaries", h.conversations.SummaryCheckpoint())
	case "prepare":
		return h.prepareDisplay(ctx, user, q)
	case "speech-input":
		return j.New("result", displaySpeechInput(objectValue(q.Get("args")), objectValue(q.Get("status"))))
	case "offline":
		return j.New("result", offlineDisplay(stringValue(q.Get("error"))))
	case "speech-result":
		return j.New("result", displaySpeechResult(objectValue(q.Get("status")), objectValue(q.Get("metadata"))))
	case "speech-error":
		return j.New("result", displaySpeechError(stringValue(q.Get("error"))))
	}
	return j.New("error", "Unknown display application operation")
}

func (h *Handler) prepareDisplay(ctx context.Context, user string, q *j.Object) (reply *j.Object) {
	h.conversations.Observe(objectValue(q.Get("conversation")))
	h.conversations.ObserveSummaries(objectValue(q.Get("sessionSummaries")))
	defer func() {
		for _, field := range []string{"source", "media"} {
			if q.Has(field) {
				reply.Set(field, q.Get(field))
			}
		}
		reply.Set("conversation", h.conversations.Checkpoint())
		reply.Set("sessionSummaries", h.conversations.SummaryCheckpoint())
		if objectValue(reply.Get("next")) != nil {
			q.Set("conversation", h.conversations.Checkpoint())
			q.Set("sessionSummaries", h.conversations.SummaryCheckpoint())
		}
	}()
	name := stringValue(q.Get("name"))
	if name == "" {
		name = stringValue(q.Get("op"))
	}
	args := objectValue(q.Get("args"))
	if name == "display_status" {
		return j.New("result", j.New("kind", "display-request", "path", "/status", "method", "GET", "timeoutMs", float64(3000)))
	}
	if q.Get("stage") == "display-link" {
		return h.publishDisplayLink(q)
	}
	command, err := displayInput(name, args)
	if err != nil {
		return fileReply(nil, err)
	}
	plan := j.New("kind", "display-request", "method", "POST", "timeoutMs", float64(15000), "body", command)
	if name == "display_set" {
		plan.Set("path", "/display")
		if command.Get("mode") != "media" {
			return j.New("result", plan)
		}
		id, ok := args.Get("asset_id").(string)
		if !ok {
			return j.New("error", "media mode requires an asset_id from the media library")
		}
		if err := h.observeMedia(q.Get("media")); err != nil {
			return displayPreparationFailure(q, err)
		}
		value, err := h.mediaRun(ctx, user, "asset-file", media.Record{"id": id})
		q.Set("media", h.mediaCheckpoint())
		if err != nil {
			return displayPreparationFailure(q, err)
		}
		data := objectValue(orderedMedia(value))
		asset := objectValue(data.Get("asset"))
		mime := stringValue(asset.Get("mimeType"))
		if asset == nil || !(strings.HasPrefix(mime, "image/") || strings.HasPrefix(mime, "video/")) {
			return j.New("error", "Choose an accessible image or video asset")
		}
		path := stringValue(data.Get("path"))
		info, err := storage.Stat(path)
		if err != nil {
			return displayPreparationFailure(q, err)
		}
		metadata := command.Copy().Merge(j.New("mime", mime, "asset_id", asset.Get("id")))
		plan.Del("body")
		plan.Merge(j.New("timeoutMs", float64(120000), "file", j.New("path", path, "size", float64(info.Size()), "mime", mime, "metadata", metadata)))
		return j.New("result", plan)
	}
	plan.Set("path", "/attention")
	if !args.Has("chat_id") || args.Get("chat_id") == "" {
		return j.New("result", plan)
	}
	id, ok := args.Get("chat_id").(string)
	if !ok {
		return j.New("error", "chat_id must be a saved public conversation ID")
	}
	if failure := h.publicDisplayChat(id); failure != nil {
		if failure.Get("storage") == true || stringValue(failure.Get("historyError")) != "" {
			return failure.Copy().Merge(j.New("next", q, "delay", 250, "retryable", true))
		}
		return failure
	}
	source, err := h.displaySource(objectValue(q.Get("source")))
	if source != nil {
		q.Set("source", wireObject(source))
	}
	if err != nil {
		return displayPreparationFailure(q, err)
	}
	directory := source.Shared
	path := filepath.Join(directory.Path, "phone-display-link.json")
	current, err := storage.ReadRegularFile(path)
	if err != nil && !os.IsNotExist(err) {
		return displayPreparationFailure(q, err)
	}
	if os.IsNotExist(err) && source.PhoneLink {
		return displayPreparationFailure(q, fmt.Errorf("Phone conversation link is unavailable; restore the original record before publishing its replacement"))
	}
	before := any(nil)
	if err == nil {
		before = displayLinkHash(current)
		h.rememberPhoneLink(q)
	}
	link := j.New("link", uuid(), "id", id)
	command.Set("link_id", link.Get("link"))
	q.Merge(j.New("stage", "display-link", "displayPlan", plan, "displayLink", link, "displayLinkBefore", before, "displayDirectory", wireObject(directory)))
	return j.New("next", q)
}

func displayLinkHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (h *Handler) publishDisplayLink(q *j.Object) *j.Object {
	var directory storage.DirectoryIdentity
	if err := decode(q.Get("displayDirectory"), &directory); err != nil {
		return fileReply(nil, err)
	}
	if err := directory.Check(); err != nil {
		return displayPreparationFailure(q, err)
	}
	source, err := h.displaySource(objectValue(q.Get("source")))
	if source != nil {
		q.Set("source", wireObject(source))
	}
	if err != nil {
		return displayPreparationFailure(q, err)
	}
	path := filepath.Join(directory.Path, "phone-display-link.json")
	current, err := storage.ReadRegularFile(path)
	if err != nil && !os.IsNotExist(err) {
		return displayPreparationFailure(q, err)
	}
	if os.IsNotExist(err) && q.Get("displayLinkBefore") != nil {
		return displayPreparationFailure(q, fmt.Errorf("Phone conversation link is unavailable; restore the original record before publishing its replacement"))
	}
	intended := j.Encode(q.Get("displayLink"))
	if err == nil && string(current) == string(intended) {
		h.rememberPhoneLink(q)
		if err := storage.ConfirmPublication(path); err != nil {
			return displayPreparationFailure(q, err)
		}
		return j.New("result", q.Get("displayPlan"))
	}
	before := any(nil)
	if err == nil {
		before = displayLinkHash(current)
	}
	if before != q.Get("displayLinkBefore") {
		return j.New("error", "Phone conversation link changed; the newer link was preserved. Retry the attention request if it is still needed.")
	}
	if failure := h.publicDisplayChat(stringValue(objectValue(q.Get("displayLink")).Get("id"))); failure != nil {
		if failure.Get("storage") == true || stringValue(failure.Get("historyError")) != "" {
			return failure.Copy().Merge(j.New("next", q, "delay", 250, "retryable", true))
		}
		return failure
	}
	published, err := storage.WriteFile(path, intended, false)
	if published {
		h.rememberPhoneLink(q)
	}
	if err != nil {
		return displayPreparationFailure(q, err)
	}
	if !published {
		return displayPreparationFailure(q, fmt.Errorf("Phone conversation link publication is pending"))
	}
	return j.New("result", q.Get("displayPlan"))
}

func (h *Handler) publicDisplayChat(id string) *j.Object {
	reply := h.conversationToolCall(j.New("action", "application", "command", "phone-target", "directory", filepath.Join(h.root, "users", h.defaultUser, "chats"), "sessionId", id))
	if reply.Get("error") != nil {
		return reply
	}
	if reply.Get("result") != true {
		return j.New("error", "Choose an active public conversation from the primary profile; private thinking cannot be opened on the phone")
	}
	return nil
}

func displayPreparationFailure(q *j.Object, err error) *j.Object {
	return fileReply(nil, err).Merge(j.New("next", q, "delay", 250, "storage", true, "retryable", true))
}

func (h *Handler) beginDisplayTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "display-prepare")
	return h.displayToolStep(ctx, q)
}

func (h *Handler) displayToolStep(ctx context.Context, q *j.Object) *j.Object {
	if q.Get("stage") == "display-attention-accepted" {
		input := displaySpeechInput(objectValue(q.Get("args")), objectValue(q.Get("displayStatus")))
		if input == nil {
			return h.retainToolReply(ctx, q, displayToolResult("display_attention", objectValue(q.Get("displayStatus"))))
		}
		return h.audioToolEffect(ctx, q, j.New("kind", "speech-prepare", "input", input))
	}
	if q.Get("stage") == "display-speech-ready" {
		return h.audioToolEffect(ctx, q, j.New("kind", "display-speech", "speech", q.Get("displaySpeech")))
	}
	reply := h.prepareDisplay(ctx, stringValue(objectValue(q.Get("toolInvocation")).Get("user")), q)
	if reply.Get("next") != nil || reply.Get("error") != nil {
		return h.retainToolReply(ctx, q, reply)
	}
	q.Del("stage")
	q.Set("effect", reply.Get("result"))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) displayEffectOutcome(ctx context.Context, q, effect, outcome *j.Object) *j.Object {
	name := stringValue(objectValue(q.Get("toolInvocation")).Get("name"))
	if outcome.Get("error") != nil {
		if name == "display_status" {
			return h.retainToolReply(ctx, q, displayToolResult(name, offlineDisplay(stringValue(outcome.Get("error")))))
		}
		if effect.Get("kind") == "display-speech" || effect.Get("kind") == "speech-prepare" {
			outcome = outcome.Copy()
			outcome.Set("error", displaySpeechError(stringValue(outcome.Get("error"))))
		}
		return h.retainToolReply(ctx, q, outcome.Copy())
	}
	if effect.Get("kind") == "speech-prepare" {
		speech := j.New("text", objectValue(q.Get("args")).Get("message")).Merge(objectValue(outcome.Get("result")))
		q.Del("effect")
		q.Merge(j.New("stage", "display-speech-ready", "displaySpeech", speech))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	if effect.Get("kind") == "display-speech" {
		status := displaySpeechResult(objectValue(q.Get("displayStatus")), objectValue(outcome.Get("result")))
		return h.retainToolReply(ctx, q, displayToolResult(name, status))
	}
	status := objectValue(outcome.Get("result"))
	if name != "display_attention" {
		return h.retainToolReply(ctx, q, displayToolResult(name, status))
	}
	q.Merge(j.New("stage", "display-attention-accepted", "displayStatus", status))
	q.Del("effect")
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func displaySpeechResult(status, metadata *j.Object) *j.Object {
	status = status.Copy()
	status.Set("speech", j.New("played", true).Merge(metadata))
	return status
}
func displaySpeechError(message string) string {
	return "Attention was already shown, but speech failed. Inspect display_status before repeating: " + message
}
