package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

type mediaCodecCall struct {
	done  chan struct{}
	value any
	err   error
}

// Codec admission and publication use the existing media owner. Identical
// derived requests share the original operation, as their TS callers did.
func (h *Handler) processMedia(ctx context.Context, user string, request media.Record) (any, error) {
	reply, err := h.runLocalWrite(ctx, j.New("domain", "media-processing-step", "user", user, "callId", request["callId"], "request", orderedMedia(request)), false)
	if err != nil {
		return nil, err
	}
	if reply.Has("error") {
		return nil, codecFailure(reply)
	}
	return plainMedia(reply.Get("result")), nil
}

// Cancellation controls the original retained frame. A control arriving before
// its request waits for that admission; it cannot cancel an unrelated/new call.
func (h *Handler) cancelMediaProcessing(ctx context.Context, input *j.Object) *j.Object {
	id, user := stringValue(input.Get("callId")), stringValue(input.Get("user"))
	if id == "" || user == "" {
		return fileReply(nil, errors.New("Original media caller is required"))
	}
	for ctx.Err() == nil {
		h.pendingMu.Lock()
		call := h.pending[id]
		h.pendingMu.Unlock()
		if call != nil {
			call.Lock()
			if call.user != user || call.domain != "media-processing-step" {
				call.Unlock()
				return fileReply(nil, errors.New("Media cancellation belongs to its original caller"))
			}
			if call.input != nil {
				call.input.Set("cancelled", true)
			}
			call.Unlock()
			return j.New("result", true)
		}
		if executionPause(ctx, 25*time.Millisecond, nil) != nil {
			break
		}
	}
	return fileReply(nil, ctx.Err())
}

func codecFailure(problem *j.Object) error {
	err := invocationFailure(problem.Copy().Merge(j.New("message", problem.Get("error"))))
	if problem.Get("published") == true {
		return &media.PublishedError{Cause: err}
	}
	if problem.Get("code") == "UNSUPPORTED_IMAGE_FORMAT" {
		return media.NewUnsupportedImageFormatError(err.Error())
	}
	if problem.Get("code") == "ASSET_NOT_FOUND" {
		return &media.AssetNotFoundError{ID: stringValue(problem.Get("assetId"))}
	}
	return err
}

// These are continuations of the existing prepared-write receipt. Bind the
// physical host before admission and retain its exact result before ack, so a
// replacement Core finishes publication without another codec invocation.
func (h *Handler) mediaProcessingStep(ctx context.Context, input *j.Object) *j.Object {
	user := stringValue(input.Get("user"))
	id := "media:" + stringValue(input.Get("callId"))
	next := input.Copy()
	retry := func(err error) *j.Object { return j.New("error", err.Error(), "next", next, "delay", 250) }
	host := stringValue(input.Get("executionHost"))
	if host == "" {
		value, err := h.callback(ctx, "jobProvider", user, j.New("command", "list"))
		if err != nil {
			return retry(err)
		}
		host = stringValue(objectValue(value).Get("host"))
		if host == "" {
			return retry(errors.New("Original codec execution host is unavailable"))
		}
		next.Set("executionHost", host)
		return j.New("next", next)
	}
	call := func(command string, fields *j.Object) (*j.Object, error) {
		value, err := h.callback(ctx, "jobProvider", user, j.New("command", command, "host", host, "id", id).Merge(fields))
		return objectValue(value), err
	}
	completed := objectValue(input.Get("completed"))
	if completed == nil {
		reply, err := call("status", nil)
		if err != nil {
			return retry(err)
		}
		if reply.Get("status") == "replaced" {
			return retry(errors.New("Original codec execution host is unavailable; accepted work remains retained"))
		}
		if reply.Get("status") == "missing" {
			if input.Get("cancelled") == true {
				return mediaReply(nil, context.Canceled)
			}
			physical := j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", user)), "effect", j.New("kind", "media-process", "request", input.Get("request")))
			reply, err = call("start", j.New("input", physical))
			if err != nil {
				return retry(err)
			}
		}
		if reply.Get("status") != "done" {
			if input.Get("cancelled") == true {
				if _, err := call("cancel", j.New("shutdown", input.Get("shutdown"))); err != nil {
					return retry(err)
				}
			}
			return j.New("next", next, "delay", 25)
		}
		next.Set("completed", reply)
		return j.New("next", next)
	}
	if _, err := call("ack", j.New("receipt", completed.Get("receipt"))); err != nil {
		return retry(err)
	}
	if problem := objectValue(completed.Get("failure")); problem != nil {
		return problem.Without("message").Merge(j.New("error", problem.Get("message"), "assetId", objectValue(input.Get("request")).Get("id")))
	}
	return j.New("result", completed.Get("value"))
}

func (h *Handler) deriveMedia(ctx context.Context, user string, request media.Record, retain func(process.Event) error) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	derived := request["op"] == "extract-frame" || request["op"] == "stitch-videos"
	var call *mediaCodecCall
	// The scope and derivation identify work; a caller's clock does not.
	key := string(j.Encode([]any{user, request["directory"], request["sharedDirectory"], request["op"], request["id"], request["ids"], request["frame"], request["includeAudio"], request["filename"]}))
	if derived {
		h.codecMu.Lock()
		if existing := h.codecs[key]; existing != nil {
			h.codecMu.Unlock()
			select {
			case <-existing.done:
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				return existing.value, existing.err
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if h.codecs == nil {
			h.codecs = map[string]*mediaCodecCall{}
		}
		call = &mediaCodecCall{done: make(chan struct{})}
		h.codecs[key] = call
		h.codecMu.Unlock()
	}
	value, err := h.runMediaCodec(ctx, request, retain)
	if call != nil {
		h.codecMu.Lock()
		call.value, call.err = value, err
		delete(h.codecs, key)
		close(call.done)
		h.codecMu.Unlock()
	}
	return value, err
}

func (h *Handler) runMediaCodec(ctx context.Context, request media.Record, retain func(process.Event) error) (any, error) {
	h.mediaActive.Add(1)
	defer h.mediaActive.Add(-1)
	if _, err := h.sourceRoot(nil); err != nil {
		return nil, err
	}
	configuration, err := h.mediaRuntime()
	if err != nil {
		return nil, err
	}
	q := media.Record{}
	for name, value := range request {
		q[name] = value
	}
	q["workspace"] = filepath.Join(os.TempDir(), "clara-media-"+uuid())
	q["ffmpeg"], q["ffprobe"] = objectValue(configuration.Get("media")).Get("ffmpeg"), objectValue(configuration.Get("media")).Get("ffprobe")
	if err := h.media.Prepare(q); err != nil {
		return nil, err
	}
	controls := make(chan process.Control, 1)
	value, processErr := h.media.ProcessWithPublication(ctx, q, controls, func(event process.Event) bool {
		if err := retain(event); err != nil {
			return false
		}
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return ctx.Err() == nil
	}, func() error { return h.rememberObservations(context.WithoutCancel(ctx)) })
	// Retain the final known files as well as the pre-publication directory
	// guard before acknowledging the physical outcome to the surviving host.
	if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
		if processErr == nil && request["op"] != "image-data-url" {
			return value, &media.PublishedError{Cause: err}
		}
		return value, errors.Join(processErr, err)
	}
	return value, processErr
}

// The retained executor owns the original request/result and cancellation.
// Core keeps only the actual codec handle around its single catalogue writer.
func (h *Handler) mediaCodec(ctx context.Context, input *j.Object) *j.Object {
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return physicalFailure(err)
	}
	id := stringValue(input.Get("physicalId"))
	if id == "" {
		return physicalFailure(errors.New("Physical codec identity is required"))
	}
	key := user + ":" + id
	h.codecMu.Lock()
	if input.Get("command") == "cancel" {
		cancel := h.codecHandles[key]
		h.codecMu.Unlock()
		if cancel != nil {
			if input.Get("shutdown") == true {
				cancel(conversations.ErrJobShutdown)
			} else {
				cancel(errors.New("Tool invocation cancelled"))
			}
		}
		return j.New("result", cancel != nil)
	}
	if input.Get("command") != "start" {
		h.codecMu.Unlock()
		return physicalFailure(errors.New("Unknown media codec command"))
	}
	if h.codecHandles[key] != nil {
		h.codecMu.Unlock()
		return physicalFailure(errors.New("Physical codec is already admitted"))
	}
	ctx, cancel := context.WithCancelCause(ctx)
	if h.codecHandles == nil {
		h.codecHandles = map[string]context.CancelCauseFunc{}
	}
	h.codecHandles[key] = cancel
	h.codecMu.Unlock()
	defer func() { cancel(nil); h.codecMu.Lock(); delete(h.codecHandles, key); h.codecMu.Unlock() }()
	request := objectValue(input.Get("request"))
	if !slices.Contains([]any{"extract-frame", "stitch-videos", "upload-image", "image-data-url"}, request.Get("op")) {
		return physicalFailure(errors.New("Unknown media processing operation"))
	}
	scope := h.mediaScope(user)
	for _, name := range []string{"op", "id", "ids", "frame", "includeAudio", "filename", "data", "options"} {
		if request.Has(name) {
			scope[name] = plainMedia(request.Get(name))
		}
	}
	host, callID, valid := strings.Cut(id, ":")
	if !valid {
		return physicalFailure(errors.New("Original codec owner is required"))
	}
	value, err := h.deriveMedia(ctx, user, scope, func(event process.Event) error {
		if event.Type != "workspace" && event.Type != "started" {
			return nil
		}
		_, err := h.callback(context.WithoutCancel(ctx), "jobProvider", user, j.New("command", "control", "host", host, "id", callID, "control", j.New("type", "codec-handle", "event", event.Type, "workspace", event.Data, "pid", event.PID, "birth", event.Birth)))
		return err
	})
	if err != nil {
		reply := physicalFailure(err)
		metadata := mediaReply(nil, err)
		for _, name := range []string{"published", "errno", "code"} {
			if metadata.Has(name) {
				objectValue(reply.Get("failure")).Set(name, metadata.Get(name))
			}
		}
		return reply
	}
	return j.New("value", orderedMedia(value))
}
