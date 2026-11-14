package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"time"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Display effects share the original native invocation and its receipt. A Core
// disconnect cannot repeat a cue, reopen a stream or lose the accepted result.
func (p *ExecutionProvider) displayRequest(ctx context.Context, user string, effect *j.Object) *j.Object {
	config, err := p.displayConfiguration()
	if err != nil {
		return physicalFailure(err)
	}
	timeout := contextNumber(effect.Get("timeoutMs"))
	if timeout <= 0 {
		timeout = 15000
	}
	requestCtx, cancel := context.WithTimeout(ctx, time.Duration(timeout)*time.Millisecond)
	defer cancel()
	headers := make(http.Header)
	var body io.Reader
	if image := objectValue(effect.Get("image")); image != nil {
		provider, err := readImageProvider(filepath.Dir(p.templates))
		if err != nil {
			return physicalFailure(err)
		}
		record, _ := plainMedia(image).(media.Record)
		stream, err := provider.openSource(requestCtx, record)
		if err != nil {
			return physicalFailure(err)
		}
		defer stream.Close()
		info, err := stream.Stat()
		if err != nil {
			return physicalFailure(err)
		}
		body = stream
		headers.Set("Content-Type", "image/png")
		headers.Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		headers.Set("X-Clara-Display", base64.StdEncoding.EncodeToString(j.Encode(effect.Get("imageMetadata"))))
	} else if file := objectValue(effect.Get("file")); file != nil {
		path := stringValue(file.Get("path"))
		var directory storage.DirectoryIdentity
		if err := decode(file.Get("directory"), &directory); err != nil {
			return physicalFailure(err)
		}
		if directory.Path != filepath.Dir(path) {
			return physicalFailure(errors.New("Original display media directory is required"))
		}
		root, err := directory.OpenRoot()
		if err != nil {
			return physicalFailure(err)
		}
		defer root.Close()
		pinned, err := storage.OpenFileInRoot(root, ".", os.O_RDONLY, 0)
		if err != nil {
			return physicalFailure(err)
		}
		defer pinned.Close()
		stream, info, err := storage.OpenReadFile(filepath.Join(storage.DescriptorPath(pinned), filepath.Base(path)))
		if err != nil {
			return physicalFailure(err)
		}
		defer stream.Close()
		if float64(info.Size()) != contextNumber(file.Get("size")) {
			return physicalFailure(errors.New("Saved display media changed before transfer; inspect the original asset before retrying"))
		}
		body = stream
		headers.Set("Content-Type", stringValue(file.Get("mime")))
		headers.Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		headers.Set("X-Clara-Display", base64.StdEncoding.EncodeToString(j.Encode(file.Get("metadata"))))
	} else if effect.Get("body") != nil {
		body = bytes.NewReader(j.Encode(effect.Get("body")))
		headers.Set("Content-Type", "application/json")
	}
	value, err := phoneRequest(requestCtx, config, stringValue(effect.Get("method")), stringValue(effect.Get("path")), body, headers)
	cancel()
	if err != nil {
		if effect.Get("method") != "GET" {
			err = fmt.Errorf("Phone request returned no completed receipt; inspect display_status before repeating: %w", err)
		}
		reply := physicalFailure(err)
		// A lost HTTP reply cannot prove whether the phone applied a cue.
		// Retain this outcome; neither Core reconnect nor a retry may resend it.
		objectValue(reply.Get("failure")).Set("outcomeUnknown", effect.Get("method") != "GET")
		return reply
	}
	if input := displaySpeechInput(objectValue(effect.Get("attention")), value); input != nil {
		configuration, err := readAudioConfiguration(filepath.Dir(p.templates), stringValue(effect.Get("appRoot")))
		if err != nil {
			return physicalFailure(errors.New(displaySpeechError(err.Error())))
		}
		prepared, err := p.audioValue(ctx, user, configuration, j.New("op", "prepare-speech", "input", input))
		if err != nil {
			return physicalFailure(errors.New(displaySpeechError(err.Error())))
		}
		if prepared.Has("error") {
			return physicalFailure(errors.New(displaySpeechError(stringValue(prepared.Get("error")))))
		}
		speech := j.New("text", input.Get("input")).Merge(objectValue(prepared.Get("result")))
		played := p.displaySpeech(ctx, j.New("config", configuration, "speech", speech))
		if failed := objectValue(played.Get("failure")); failed != nil {
			failed.Set("message", displaySpeechError(stringValue(failed.Get("message"))))
			return played
		}
		value = displaySpeechResult(value, objectValue(played.Get("value")))
	}
	return j.New("value", value)
}

func (p *ExecutionProvider) openDisplayChat(ctx context.Context, effect *j.Object) *j.Object {
	if _, err := p.displayConfiguration(); err != nil {
		return physicalFailure(err)
	}
	data, err := storage.ReadRegularFile(filepath.Join(filepath.Dir(p.templates), "shared/phone-display-link.json"))
	if err != nil {
		return physicalFailure(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		return physicalFailure(err)
	}
	link := objectValue(value)
	if stringValue(effect.Get("linkId")) == "" || stringValue(effect.Get("chatId")) == "" || link.Get("link") != effect.Get("linkId") || link.Get("id") != effect.Get("chatId") {
		reply := physicalFailure(errors.New("This attention request is no longer current"))
		objectValue(reply.Get("failure")).Set("status", float64(409))
		return reply
	}
	address := "http://127.0.0.1:3000/app/chat?session=" + url.QueryEscape(stringValue(link.Get("id")))
	file, args := "xdg-open", []any{address}
	available, err := storage.Exists("/usr/bin/flatpak-spawn")
	if err != nil {
		return physicalFailure(err)
	}
	if available {
		file, args = "/usr/bin/flatpak-spawn", []any{"--host", "xdg-open", address}
	}
	reply := physicalProcess(ctx, j.New("kind", "playbook-process", "request", j.New("file", file, "args", args, "cwd", effect.Get("appRoot"), "timeoutMs", float64(10000), "maxBuffer", float64(4096))))
	if reply.Has("failure") {
		return reply
	}
	result := objectValue(reply.Get("value"))
	if result.Get("exitCode") != float64(0) || result.Get("cancelled") == true || result.Get("timedOut") == true || result.Get("bufferExceeded") == true {
		reply := physicalFailure(fmt.Errorf("Unable to open conversation: %s", stringValue(result.Get("stderr"))))
		objectValue(reply.Get("failure")).Set("outcomeUnknown", result.Get("cancelled") == true || result.Get("timedOut") == true || result.Get("bufferExceeded") == true)
		return reply
	}
	return j.New("value", j.New("ok", true))
}
