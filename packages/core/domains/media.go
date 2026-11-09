package domains

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) mediaCheckpoint() *j.Object {
	h.mediaStateMu.Lock()
	defer h.mediaStateMu.Unlock()
	directories := wireObject(h.media.Checkpoint())
	records := wireObject(h.media.RecordObservations())
	enabled := h.mediaCleanupEnabled.Load()
	encoded := string(j.Encode(j.New("directories", directories, "records", records, "cleanupEnabled", enabled)))
	if encoded != h.mediaStateJSON {
		h.mediaVersion++
		h.mediaStateJSON = encoded
	}
	return j.New("owner", h.mediaOwner, "version", h.mediaVersion, "directories", directories, "records", records, "cleanupEnabled", enabled)
}

func (h *Handler) observeMedia(value any) error {
	if value == nil {
		return nil
	}
	state, _ := value.(*j.Object)
	var directories storage.DirectoryObservations
	if err := decode(state.Get("directories"), &directories); err != nil {
		return err
	}
	h.media.Observe(directories)
	var records map[string]map[string]string
	if err := decode(state.Get("records"), &records); err != nil {
		return err
	}
	h.media.ObserveRecords(records)
	if state.Get("owner") != h.mediaOwner && state.Get("cleanupEnabled") == true && h.mediaCleanupRestored.CompareAndSwap(false, true) {
		h.startMediaCleanup()
	}
	return nil
}

func (h *Handler) mediaCall(ctx context.Context, input *j.Object) *j.Object {
	if err := h.observeMedia(input.Get("media")); err != nil {
		return fileReply(nil, err)
	}
	request, ok := plainMedia(input.Get("request")).(media.Record)
	if !ok {
		return j.New("error", "Expected media request")
	}
	if err := h.media.Prepare(request); err != nil {
		reply := mediaReply(nil, err)
		reply.Set("retryable", true)
		return reply
	}
	checkpoint := h.mediaCheckpoint()
	if input.Get("prepareOnly") == true {
		return j.New("result", nil, "media", checkpoint)
	}
	var previous storage.DirectoryObservations
	if err := decode(objectValue(input.Get("media")).Get("directories"), &previous); err != nil {
		return fileReply(nil, err)
	}
	if !reflect.DeepEqual(previous, h.media.Checkpoint()) {
		return j.New("next", input.Copy().Merge(j.New("media", checkpoint)), "media", checkpoint)
	}
	if request["op"] == "references" {
		h.conversations.Observe(objectValue(input.Get("conversation")))
		agendaAdmitted(ctx)
		value, err := h.currentMediaReferences(ctx)
		return mediaReply(value, err)
	}
	if request["op"] == "asset-data-url" {
		user, err := h.userID(stringValue(request["owner"]))
		if err != nil {
			return mediaReply(nil, err)
		}
		value, err := h.assetDataURL(ctx, user, request)
		return mediaReply(value, err)
	}
	switch request["op"] {
	case "delete-files", "delete-library":
		agendaAdmitted(ctx)
		user, err := h.userID(stringValue(input.Get("user")))
		if err != nil {
			return mediaReply(nil, err)
		}
		remove := h.deleteMediaFiles
		if request["op"] == "delete-library" {
			remove = h.deleteLibraryMedia
		}
		value, err := remove(ctx, user, stringValue(request["id"]), input)
		return mediaReply(value, err)
	case "cleanup-retry":
		agendaAdmitted(ctx)
		return mediaReply(nil, h.retryMediaDeletions(ctx))
	case "history-prune":
		h.conversations.Observe(objectValue(input.Get("conversation")))
		agendaAdmitted(ctx)
		value, err := h.cleanupPlaybookHistory(ctx, contextNumber(request["now"]))
		return mediaReply(value, err)
	}
	value, err := h.media.RunAdmitted(request, func() { agendaAdmitted(ctx) })
	if request["op"] == "scan-deletions" && err == nil {
		for _, row := range value.([]media.Record) {
			user := stringValue(row["user"])
			if normalized, err := h.userID(user); err != nil || normalized != user {
				row["error"] = "Invalid media owner"
				delete(row, "deletion")
			}
		}
	}
	return mediaReply(value, err)
}

func mediaReply(value any, err error) *j.Object {
	if err == nil {
		return j.New("result", orderedMedia(value))
	}
	reply, decodeError := j.Decode(media.Reply(nil, err))
	if decodeError != nil {
		return fileReply(nil, err)
	}
	result := objectValue(reply)
	var observation mediaObservationError
	if errors.As(err, &observation) {
		result.Set("retryable", true)
	}
	return result
}

// The media package keeps ordinary map records. Preserve numeric values while
// crossing Core's ordered-value boundary, including supported special numbers.
func plainMedia(value any) any {
	switch value := value.(type) {
	case *j.Object:
		if value == nil {
			return nil
		}
		result := media.Record{}
		for _, key := range value.Keys() {
			result[key] = plainMedia(value.Get(key))
		}
		return result
	case []any:
		result := make([]any, len(value))
		for i, v := range value {
			result[i] = plainMedia(v)
		}
		return result
	case string:
		return j.UTF8(value)
	default:
		return value
	}
}

func orderedMedia(value any) any {
	switch value := value.(type) {
	case media.Record:
		if value == nil {
			return nil
		}
		result := j.New()
		for key, v := range value {
			result.Set(key, orderedMedia(v))
		}
		return result
	case map[string]any:
		return orderedMedia(media.Record(value))
	case []any:
		result := make([]any, len(value))
		for i, v := range value {
			result[i] = orderedMedia(v)
		}
		return result
	default:
		// Typed native rows/slices carry ordinary, finite canonical metadata.
		data, err := json.Marshal(value)
		if err != nil {
			return value
		}
		decoded, err := j.Decode(data)
		if err != nil {
			return value
		}
		return decoded
	}
}
