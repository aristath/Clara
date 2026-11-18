package domains

import (
	"context"
	"errors"
	"path/filepath"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Physical capture retains its WAV until the single media owner confirms this
// original publication. Recovering Core never opens the microphone again.
func (h *Handler) publishCapture(ctx context.Context, user string, q *j.Object) *j.Object {
	id := stringValue(q.Get("id"))
	value, err := h.mediaRun(ctx, user, "publication-record", media.Record{"id": id})
	if err != nil {
		if errors.Is(err, media.ErrPublicationDeleted) {
			return j.New("error", err.Error(), "code", "MEDIA_PUBLICATION_DELETED")
		}
		return mediaReply(nil, err)
	}
	if row, _ := value.(media.Record); row != nil {
		return j.New("result", orderedMedia(value))
	}
	file, _, err := storage.OpenReadFile(stringValue(q.Get("path")))
	if err != nil {
		return mediaReply(nil, err)
	}
	defer file.Close()
	row, err := h.publishMedia(ctx, filepath.Join(h.root, "users", user, "assets"), file,
		media.Record{"id": id, "filename": "clara-microphone.wav", "mimeType": "audio/wav", "source": "tool", "stream": true, "recover": true}, contextNumber(q.Get("now")))
	return mediaReply(row, err)
}
