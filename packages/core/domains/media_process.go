package domains

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"sync"
	"time"

	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// One invocation, no replay. The existing execution host admits and supervises
// codec children while all source resolution and publication use h.media.
func (h *Handler) mediaProcessHTTP(w http.ResponseWriter, r *http.Request) {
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
		jsonResponse(w, 400, j.New("error", "Expected media process request"))
		return
	}
	source, err := h.sourceRoot(objectValue(input.Get("source")))
	if err == nil {
		err = h.observeMedia(input.Get("media"))
	}
	request, ok := plainMedia(input.Get("request")).(media.Record)
	if !ok {
		jsonResponse(w, 400, j.New("error", "Expected media process request"))
		return
	}
	if err == nil {
		err = h.media.Prepare(request)
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer func() {
		cancel()
		// Release a decoder waiting for another control after processing ends.
		_ = http.NewResponseController(w).SetReadDeadline(time.Now())
		_ = r.Body.Close()
	}()
	var writing sync.Mutex
	send := func(reply *j.Object) bool {
		writing.Lock()
		defer writing.Unlock()
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, err := w.Write(append(j.Encode(reply), '\n'))
		if err == nil {
			err = http.NewResponseController(w).Flush()
		}
		if err != nil {
			cancel()
		}
		return err == nil
	}
	snapshot := func(reply *j.Object) *j.Object {
		if source != nil {
			reply.Set("source", wireObject(source))
		}
		reply.Set("media", h.mediaCheckpoint())
		return reply
	}
	if err != nil {
		reply := mediaReply(nil, err)
		reply.Set("retryable", true)
		send(snapshot(j.New("type", "result", "result", reply)))
		return
	}
	executable, err := os.Executable()
	if err != nil {
		send(snapshot(j.New("type", "result", "result", mediaReply(nil, err))))
		return
	}
	if !send(snapshot(j.New("type", "ready", "executable", executable))) {
		return
	}
	controls := make(chan process.Control)
	go func() {
		defer cancel()
		decoder := json.NewDecoder(reader)
		for {
			var control process.Control
			if decoder.Decode(&control) != nil || control.Type == "cancel" {
				return
			}
			select {
			case controls <- control:
			case <-ctx.Done():
				return
			}
		}
	}()
	result, err := h.media.ProcessWithPublication(ctx, request, controls, func(event process.Event) bool { return send(wireObject(event)) }, func() error {
		if !send(snapshot(j.New("type", "publication-ready"))) {
			return io.ErrClosedPipe
		}
		for {
			select {
			case control := <-controls:
				if control.Type == "admit-publication" {
					return nil
				}
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	})
	send(snapshot(j.New("type", "result", "result", mediaReply(result, err))))
}
