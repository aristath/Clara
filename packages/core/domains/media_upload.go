package domains

import (
	"bufio"
	"net/http"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) mediaUploadHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		jsonResponse(w, 405, j.New("error", "Method not allowed"))
		return
	}
	_ = http.NewResponseController(w).EnableFullDuplex()
	reader := bufio.NewReader(r.Body)
	header, err := reader.ReadBytes('\n')
	if err != nil {
		jsonResponse(w, 400, j.New("error", err.Error()))
		return
	}
	value, err := j.Decode(header)
	input, ok := value.(*j.Object)
	if err != nil || !ok {
		jsonResponse(w, 400, j.New("error", "Expected media upload request"))
		return
	}
	source, err := h.sourceRoot(objectValue(input.Get("source")))
	if err == nil {
		err = h.observeMedia(input.Get("media"))
	}
	request, ok := plainMedia(input.Get("request")).(media.Record)
	if !ok {
		jsonResponse(w, 400, j.New("error", "Expected media upload request"))
		return
	}
	if err == nil {
		err = h.media.Prepare(request)
	}
	send := func(reply *j.Object) error {
		if source != nil {
			reply.Set("source", wireObject(source))
		}
		reply.Set("media", h.mediaCheckpoint())
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, err := w.Write(append(j.Encode(reply), '\n'))
		if err == nil {
			err = http.NewResponseController(w).Flush()
		}
		return err
	}
	if err != nil {
		reply := mediaReply(nil, err)
		reply.Set("retryable", true)
		_ = send(reply)
		return
	}
	options, _ := request["options"].(media.Record)
	now, _ := request["now"].(float64)
	body := media.NewUploadReader(reader, func() error { return send(j.New("ready", true)) })
	result, err := h.media.Publish(stringValue(request["directory"]), body, options, now)
	_ = send(mediaReply(media.AssetFromRecord(result, false), err))
}
