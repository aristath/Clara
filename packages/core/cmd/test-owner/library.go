package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"

	chatcontext "github.com/aristath/go-chat-context"
	instructions "github.com/aristath/go-instructions"
	settings "github.com/aristath/go-settings"
	sounds "github.com/aristath/go-sounds"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

// Browser fixtures exercise native libraries with disposable files. Reuse this
// test-only executable instead of restoring retired application worker commands.
func runLibrary(domain string, input io.Reader, output io.Writer) error {
	reader := bufio.NewReader(input)
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		if len(data) == 0 {
			return nil
		}
		value, decodeErr := j.Decode(data)
		frame := object(value)
		if decodeErr != nil || frame == nil {
			return errors.New("Invalid browser fixture frame")
		}
		q := object(frame.Get("request"))
		if q == nil {
			return errors.New("Browser fixture request required")
		}
		var reply map[string]any
		switch domain {
		case "tokenizer":
			reply = map[string]any{"value": chatcontext.Estimate(values(q.Get("messages")), values(q.Get("tools")), "safety")}
		case "settings":
			if q.Get("op") != "validate-device" && q.Get("op") != "validate-user" && q.Get("op") != "normalize-device" {
				return errors.New("Browser fixture allows only settings validation")
			}
			reply = map[string]any{"value": settings.Run(q)}
		case "sounds":
			if q.Get("op") != "validate-sequence" {
				return errors.New("Browser fixture allows only sound validation")
			}
			reply = map[string]any{"value": sounds.Run(context.Background(), j.New("op", "validate-sequence", "sequence", q.Get("sequence"), "catalog", q.Get("catalog"), "includeDisabled", true))}
		case "instructions":
			var request instructions.Request
			if err := json.Unmarshal(j.Encode(q), &request); err != nil {
				return err
			}
			if err := fixtureLibraryRoot(request.CoreRoot); err != nil {
				return err
			}
			if err := fixtureLibraryRoot(request.OverlayRoot); err != nil {
				return err
			}
			reply = map[string]any{"value": instructions.Run(request)}
		case "workspace":
			var request workspace.Request
			if err := json.Unmarshal(j.Encode(q), &request); err != nil {
				return err
			}
			if err := fixtureLibraryRoot(request.Root); err != nil {
				return err
			}
			result, err := workspace.Run(request)
			reply = map[string]any{"value": result}
			if err != nil {
				reply["error"] = err.Error()
			}
		default:
			return errors.New("Unknown browser fixture library")
		}
		encoded, err := json.Marshal(map[string]any{"id": frame.Get("id"), "reply": reply})
		if err != nil {
			return err
		}
		if _, err := output.Write(append(encoded, '\n')); err != nil {
			return err
		}
	}
}

func fixtureLibraryRoot(root string) error {
	base, err := storage.CanonicalWritePath(os.TempDir())
	if err != nil {
		return err
	}
	path, err := storage.CanonicalWritePath(root)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(base, path)
	if err != nil || relative == "." || !filepath.IsLocal(relative) {
		return errors.New("Browser fixtures accept only disposable temporary roots")
	}
	return nil
}
