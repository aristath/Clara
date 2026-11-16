package domains

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookMediaSourcesUseTheExistingVisibleMediaOwner(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("source lookup invoked a model") })
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	a := &playbookActions{p: &playbookPump{x: x, user: "user-1"}, settings: j.New(), scope: j.New("profile", "playbooks"), toolContext: j.New()}
	var pixels bytes.Buffer
	if err := png.Encode(&pixels, image.NewNRGBA(image.Rect(0, 0, 2, 3))); err != nil {
		t.Fatal(err)
	}
	for _, owner := range []string{"user-1", "clara"} {
		id := owner + "-source"
		directory := filepath.Join(h.root, "users", owner, "assets")
		record, err := h.media.Publish(directory, bytes.NewReader(pixels.Bytes()), media.Record{
			"id": id, "filename": id + ".png", "mimeType": "image/png", "source": "tool",
			"provenance": media.Record{"tool": "generate_image", "parameters": media.Record{"style": owner + "-style"}},
		}, 1000)
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(directory, stringValue(record["storageKey"]))
		for _, input := range []string{id, path} {
			value, err := a.mediaSource(t.Context(), "imageSource", input)
			result := objectValue(value)
			if err != nil || result.Get("path") != path || result.Get("width") != float64(2) || result.Get("height") != float64(3) || result.Get("sha256") != fmt.Sprintf("%x", sha256.Sum256(pixels.Bytes())) {
				t.Fatalf("source inspection lost visible ownership/pixels: input=%s err=%v result=%s", input, err, j.Encode(value))
			}
			value, err = a.mediaSource(t.Context(), "videoSource", input)
			want := j.New("asset_id", id, "styles", []any{owner + "-style"}, "tool", "generate_image")
			if err != nil || !j.DeepEqual(value, want) {
				t.Fatalf("video source metadata changed: input=%s err=%v result=%s", input, err, j.Encode(value))
			}
		}
	}
	path := filepath.Join(t.TempDir(), "local-source.png")
	if err := os.WriteFile(path, pixels.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	relative, err := filepath.Rel(h.appRoot, path)
	if err != nil {
		t.Fatal(err)
	}
	value, err := a.mediaSource(t.Context(), "imageSource", relative)
	if err != nil || objectValue(value).Get("path") != path {
		t.Fatal("relative source path changed", err, value)
	}
	if value, err := a.mediaSource(t.Context(), "videoSource", path); err != nil || value != nil {
		t.Fatal("unregistered image acquired visible asset provenance", value, err)
	}
	assets := filepath.Join(h.root, "users", "user-1", "assets")
	if err := os.Rename(assets, assets+".offline"); err != nil {
		t.Fatal(err)
	}
	_, unavailable := a.mediaSource(t.Context(), "videoSource", "user-1-source")
	if err := os.Rename(assets+".offline", assets); err != nil {
		t.Fatal(err)
	}
	var pending *conversations.JobStorageError
	if !errors.As(unavailable, &pending) {
		t.Fatal("unavailable catalog became missing source provenance", unavailable)
	}
	if value, err := a.mediaSource(t.Context(), "videoSource", "user-1-source"); err != nil || value == nil {
		t.Fatal("restoring the original catalog failed to recover source lookup", value, err)
	}
	for _, method := range []string{"imageSource", "videoSource"} {
		field := map[string]string{"imageSource": "input_path", "videoSource": "start_frame"}[method]
		for _, row := range []struct {
			input any
			key   string
		}{{float64(3), "tool_errors.string_required"}, {" \t", "tool_errors.field_required"}} {
			want, err := h.llmString(row.key, map[string]any{"field": field})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := a.mediaSource(t.Context(), method, row.input); err == nil || err.Error() != want {
				t.Fatalf("required source argument changed: method=%s input=%v err=%v want=%s", method, row.input, err, want)
			}
		}
	}
}

func TestNativePlaybookHelperWaitsForItsOriginalMediaCatalogToReturn(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("source lookup invoked a model") })
	h := f.pump.x.handler
	assets := filepath.Join(h.root, "users", "user-1", "assets")
	var pixels bytes.Buffer
	if err := png.Encode(&pixels, image.NewNRGBA(image.Rect(0, 0, 2, 3))); err != nil {
		t.Fatal(err)
	}
	if _, err := h.media.Publish(assets, bytes.NewReader(pixels.Bytes()), media.Record{"id": "retained-source", "filename": "source.png", "mimeType": "image/png"}, 1000); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(assets, assets+".offline"); err != nil {
		t.Fatal(err)
	}
	restored := false
	defer func() {
		if !restored {
			if err := os.Rename(assets+".offline", assets); err != nil {
				t.Error(err)
			}
		}
	}()
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	marker := filepath.Join(dir, "script-starts")
	script := fmt.Sprintf(`const fs=require("node:fs"), marker=%s;
fs.writeFileSync(marker,(fs.existsSync(marker)?fs.readFileSync(marker,"utf8"):"")+"x");
const source=await videoSource("retained-source");
if(source?.asset_id!=="retained-source")throw new Error("Catalog outage became an empty source");
await finish({ok:true,text:source.asset_id});`, j.Quote(marker))
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	original := h.effect
	unavailable := make(chan struct{}, 1)
	observations := 0
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && strings.HasSuffix(stringValue(pending.Get("callId")), "/call:0") && pending.Get("prepared") != nil {
			observations++
			if observations == 2 {
				// Preparation is retained once; the second observation follows
				// an actual failed catalog read inside s.execute.
				unavailable <- struct{}{}
			}
		}
		return original(ctx, action, user, args)
	}
	type result struct {
		status string
		err    error
	}
	done := make(chan result, 1)
	go func() { status, err := f.pump.runNative(t.Context(), f.request); done <- result{status, err} }()
	select {
	case <-unavailable:
	case outcome := <-done:
		t.Fatal("helper completed before recovering its known catalog", outcome, string(j.Encode(f.call("getPlaybookRun", "run"))))
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not observe the catalog outage")
	}
	if err := os.Rename(assets+".offline", assets); err != nil {
		t.Fatal(err)
	}
	restored = true
	select {
	case outcome := <-done:
		starts, err := os.ReadFile(marker)
		if outcome.err != nil || outcome.status != "done" || err != nil || string(starts) != "x" || objectValue(f.call("getPlaybookRun", "run")).Get("status") != "succeeded" {
			t.Fatal("catalog repair failed or replayed the script body", outcome, err, string(starts))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("helper did not recover after its original catalog returned")
	}
}
