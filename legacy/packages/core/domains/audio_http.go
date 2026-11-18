package domains

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"

	transcription "github.com/aristath/go-audio-transcription"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func audioPath(path string) bool {
	if soundPath(path) {
		return true
	}
	return containsString([]string{"/api/audio/inputs", "/api/audio/outputs", "/api/audio/level", "/api/audio/input-level", "/api/audio/playback", "/api/audio/record", "/api/audio/voice", "/api/audio/voice/focus"}, path) || strings.HasPrefix(path, "/api/audio/speech/")
}

func (h *Handler) audioCall(ctx context.Context, user string, request *j.Object) (any, error) {
	config, err := h.audioConfig()
	if err != nil {
		return nil, err
	}
	value, err := h.callback(ctx, "audio", user, request.Copy().Merge(j.New("config", config)))
	if err != nil {
		return nil, err
	}
	reply := objectValue(value)
	if reply.Has("error") {
		status := int(contextNumber(reply.Get("status")))
		if status == 0 {
			status = 500
		}
		return nil, failure{status, stringValue(reply.Get("error"))}
	}
	return reply.Get("result"), nil
}

func (h *Handler) readSpeech(ctx context.Context, user, id string, session any) (*j.Object, error) {
	if session != nil {
		sessionID, ok := session.(string)
		if !ok || sessionID == "" || len(j.CodeUnits(sessionID)) > 180 {
			return nil, failure{400, "A chat session is required"}
		}
		fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", sessionID, "includeStreaming", true)
		chat, err := h.conversationRead(fields, "store-session")
		if err != nil {
			return nil, err
		}
		if chat == nil {
			return nil, failure{404, "Chat not found"}
		}
		if err := h.conversationUnlocked(fields, objectValue(chat)); err != nil {
			return nil, err
		}
		messages, err := h.conversationRead(fields, "messages")
		if err != nil {
			return nil, err
		}
		for _, message := range values(messages) {
			for _, value := range values(objectValue(objectValue(message).Get("content")).Get("parts")) {
				part := objectValue(value)
				if part.Get("type") == "audio" && part.Get("assetId") == id && isToolSpeechSettings(part.Get("speech")) && truthy(part.Get("transcript")) {
					return toolSpeechSettings(objectValue(part.Get("speech"))).Merge(j.New("text", part.Get("transcript"))), nil
				}
			}
		}
		return nil, failure{404, "Speech attachment not found in this chat"}
	}
	value, err := h.mediaRun(ctx, user, "asset-file", media.Record{"id": id})
	if err != nil {
		return nil, err
	}
	file := objectValue(orderedMedia(value))
	if file == nil {
		return nil, failure{404, "Speech attachment not found"}
	}
	if objectValue(file.Get("asset")).Get("mimeType") != speechRecipeMIME {
		return nil, failure{415, "Attachment is not speech data"}
	}
	source, err := h.media.OpenSource(ctx, h.mediaScope(user), id)
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, failure{404, "Speech attachment not found"}
	}
	defer source.Close()
	data, err := io.ReadAll(io.LimitReader(source.File, 1024*1024+1))
	if err != nil {
		return nil, err
	}
	if len(data) > 1024*1024 {
		return nil, failure{413, "Speech data exceeds 1 MiB"}
	}
	speech, err := parseSpeechJSON(data)
	if err != nil {
		return nil, err
	}
	if !isToolSpeechPlayback(speech) {
		return nil, failure{422, "Invalid speech data"}
	}
	return toolSpeechSettings(objectValue(speech)).Merge(j.New("text", objectValue(speech).Get("text"))), nil
}

func (h *Handler) streamAudio(w http.ResponseWriter, r *http.Request, user string, speech *j.Object, format string) error {
	if h.executionDraining.Load() {
		return failure{503, "Audio admission is paused while accepted work drains"}
	}
	if h.streamEffect == nil {
		return failure{503, "Native audio streaming is temporarily unavailable"}
	}
	config, err := h.audioConfig()
	if err != nil {
		return err
	}
	if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
		return failure{503, err.Error()}
	}
	response, err := h.streamEffect(r.Context(), "audioStream", user, j.New("input", speechPlaybackInput(speech, nil), "config", config, "format", format))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	for key, values := range response.Header {
		for _, value := range values {
			w.Header().Add(key, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	_ = http.NewResponseController(w).Flush()
	if _, err := io.Copy(flushedMediaWriter{w}, response.Body); err != nil && r.Context().Err() == nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}

func (h *Handler) audioHTTP(w http.ResponseWriter, r *http.Request, user string) (int, any, error, bool) {
	if soundPath(r.URL.Path) {
		return h.soundHTTP(w, r, user)
	}
	path := r.URL.Path
	methodPath := r.Method + " " + path
	if _, ok := mediaItemID(path, "/api/audio/speech/"); ok {
		methodPath = r.Method + " /api/audio/speech/[id]"
	}
	switch methodPath {
	case "GET /api/audio/inputs", "GET /api/audio/outputs", "GET /api/audio/level", "GET /api/audio/input-level",
		"POST /api/audio/playback", "DELETE /api/audio/playback", "POST /api/audio/record", "DELETE /api/audio/record",
		"POST /api/audio/speech/[id]", "GET /api/audio/voice", "DELETE /api/audio/voice", "POST /api/audio/voice/focus":
	default:
		status, value, err := notFound()
		return status, value, err, false
	}
	if h.executionDraining.Load() && (methodPath == "POST /api/audio/playback" || methodPath == "POST /api/audio/record") {
		return 0, nil, failure{503, "Audio admission is paused while accepted work drains"}, false
	}
	if path == "/api/audio/voice" || path == "/api/audio/voice/focus" {
		status, value, err := h.voiceHTTP(r, user)
		return status, value, err, false
	}
	if (path == "/api/audio/playback" || path == "/api/audio/record") && r.Method == "DELETE" {
		op := "stop-playback"
		if path == "/api/audio/record" {
			op = "stop-recording"
		}
		_, err := h.audioCall(r.Context(), user, j.New("op", op))
		return 200, j.New("ok", true), err, false
	}
	if path == "/api/audio/record" && r.Method == "POST" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err, false
		}
		device, ok := input.Get("device").(string)
		if !ok || len(j.CodeUnits(device)) > 512 {
			return 0, nil, failure{400, "A microphone is required"}, false
		}
		value, err := h.runAudioApplication(r.Context(), user, j.New("kind", "audio-capture", "device", device, "seconds", float64(5), "options", j.New()))
		if err != nil {
			return 0, nil, err, false
		}
		recording := objectValue(value)
		result := j.New("assetId", objectValue(recording.Get("asset")).Get("id"), "peak", recording.Get("peak"))
		if transcript := objectValue(recording.Get("transcript")); transcript != nil {
			result.Merge(transcript).Set("ok", true)
		} else {
			message := recording.Get("error")
			if message == nil {
				message = "Transcription failed"
			}
			result.Merge(j.New("ok", false, "error", message))
		}
		return 200, result, nil, false
	}
	if path == "/api/audio/playback" && r.Method == "POST" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err, false
		}
		effect, err := h.audioPlaybackEffect(r.Context(), user, input)
		if err == nil {
			_, err = h.runAudioApplication(r.Context(), user, effect)
		}
		return 200, j.New("ok", true), err, false
	}
	if r.Method == "GET" && (path == "/api/audio/inputs" || path == "/api/audio/outputs") {
		request := j.New("op", "inputs")
		if path == "/api/audio/outputs" {
			settings := h.privateSettings(user, j.New("op", "load-device"))
			if settings.Has("error") {
				return 0, nil, errors.New(j.String(settings.Get("error"))), false
			}
			request.Merge(j.New("op", "outputs", "devices", objectValue(settings.Get("result")).Get("audioOutputDevices")))
		}
		value, err := h.audioCall(r.Context(), user, request)
		if err == nil && path == "/api/audio/inputs" {
			config, failure := transcription.ReadConfig(filepath.Join(h.appRoot, "data", "audio.json"))
			if failure != nil {
				err = failure
			} else {
				objectValue(value).Set("transcriptionInstances", len(config.StreamingBaseURLs))
			}
		}
		return 200, value, err, false
	}
	if id, ok := mediaItemID(path, "/api/audio/speech/"); ok && r.Method == "POST" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err, false
		}
		// Explicit null is an invalid chat identifier, whereas omission selects
		// an owned recipe. Preserve this distinction at the HTTP boundary.
		if input.Has("sessionId") && input.Get("sessionId") == nil {
			return 0, nil, failure{400, "A chat session is required"}, false
		}
		speech, err := h.readSpeech(r.Context(), user, id, input.Get("sessionId"))
		if err == nil {
			err = h.streamAudio(w, r, user, speech, "ndjson")
		}
		return 0, nil, err, err == nil
	}
	if r.Method == "GET" && (path == "/api/audio/level" || path == "/api/audio/input-level") {
		err := h.audioLevelHTTP(w, r, user, path == "/api/audio/input-level")
		return 0, nil, err, err == nil
	}
	status, value, err := notFound()
	return status, value, err, false
}

var audioDeviceID = regexp.MustCompile(`^[a-zA-Z0-9_.:-]+$`)

func (h *Handler) audioPlaybackEffect(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	if input.Get("test") == true {
		devices, ok := input.Get("devices").([]any)
		if !ok {
			return nil, failure{400, "An audio output is required"}
		}
		for _, value := range devices {
			device, ok := value.(string)
			if !ok || len(j.CodeUnits(device)) > 512 || !audioDeviceID.MatchString(device) {
				return nil, failure{400, "An audio output is required"}
			}
		}
		return j.New("kind", "audio-playback", "request", j.New("op", "test-output", "devices", devices)), nil
	}
	id, ok := input.Get("assetId").(string)
	if !ok || len(j.CodeUnits(id)) > 100 {
		return nil, failure{400, "An audio asset ID is required"}
	}
	var speech *j.Object
	var err error
	if input.Has("sessionId") {
		if input.Get("sessionId") == nil {
			return nil, failure{400, "A chat session is required"}
		}
		speech, err = h.readSpeech(ctx, user, id, input.Get("sessionId"))
	} else {
		value, failureErr := h.mediaRun(ctx, user, "asset-file", media.Record{"id": id})
		if failureErr != nil {
			return nil, failureErr
		}
		file := objectValue(orderedMedia(value))
		if file == nil || file.Get("path") == nil {
			return nil, failure{404, "Audio attachment not found"}
		}
		mime := stringValue(objectValue(file.Get("asset")).Get("mimeType"))
		if mime == speechRecipeMIME {
			speech, err = h.readSpeech(ctx, user, id, nil)
		} else {
			if !strings.HasPrefix(mime, "audio/") {
				return nil, failure{415, "Attachment is not audio"}
			}
			info, err := storage.Stat(stringValue(file.Get("path")))
			if err != nil {
				return nil, err
			}
			if info.Size() > 10*1024*1024 {
				return nil, failure{413, "Audio exceeds the 10 MiB playback limit"}
			}
			return j.New("kind", "audio-playback", "request", j.New("op", "play-file", "path", file.Get("path"))), nil
		}
	}
	return j.New("kind", "speech-playback", "speech", speech), err
}

func (h *Handler) audioLevelHTTP(w http.ResponseWriter, r *http.Request, user string, input bool) error {
	if h.streamEffect == nil {
		return failure{503, "Audio meters are unavailable"}
	}
	config, err := h.audioConfig()
	if err != nil {
		return err
	}
	kind := "output"
	if input {
		kind = "input"
	}
	response, err := h.streamEffect(r.Context(), "liveSource", user, j.New("channel", kind, "config", config))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return failure{503, "Audio meters are unavailable"}
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	_ = http.NewResponseController(w).Flush()
	if err := streamAudioLevelEvents(w, response.Body); err != nil && r.Context().Err() == nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}

func streamAudioLevelEvents(w http.ResponseWriter, input io.Reader) error {
	reader := bufio.NewScanner(input)
	for reader.Scan() {
		value, err := j.Decode(reader.Bytes())
		if err != nil {
			return err
		}
		frame := objectValue(value)
		if frame.Get("type") != "level" {
			continue
		}
		if _, err := fmt.Fprintf(flushedMediaWriter{w}, "data: %s\n\n", j.Encode(frame.Without("type"))); err != nil {
			return err
		}
	}
	return reader.Err()
}
