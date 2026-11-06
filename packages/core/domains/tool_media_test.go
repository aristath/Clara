package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaToolsMatchActualTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/media-application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(root, "users/user-1/assets")
	for _, raw := range values(fixture.Get("seeds")) {
		options, _ := plainMedia(raw).(media.Record)
		if _, err := h.media.Publish(directory, strings.NewReader(stringValue(fixture.Get("bytes"))), options, fixture.Get("now").(float64)); err != nil {
			t.Fatal(err)
		}
		if _, err := h.media.Run(media.Record{"op": "update", "directory": directory, "id": options["id"], "patch": media.Record{"description": "A blue sea", "tags": []any{"Blue"}, "people": []any{"Clara"}}}); err != nil {
			t.Fatal(err)
		}
	}
	for _, row := range values(fixture.Get("captures")) {
		capture := objectValue(row)
		name := stringValue(capture.Get("name"))
		if name == "media_update" {
			continue
		}
		input := j.New("op", name, "args", capture.Get("args"), "context", j.New("presetFiles", []any{}))
		reply := h.mediaTool(context.Background(), "user-1", input)
		actual := j.New("result", reply.Get("result"))
		if reply.Get("error") != nil {
			actual = j.New("error", reply.Get("error"))
		}
		encoded := strings.ReplaceAll(string(j.Encode(actual)), directory, "$ASSETS")
		actualValue, err := j.Decode([]byte(encoded))
		if err != nil {
			t.Fatal(err)
		}
		if !j.DeepEqual(actualValue, capture.Get("expected")) {
			t.Errorf("%s %s: native %s != predecessor %s", name, j.Encode(capture.Get("args")), encoded, j.Encode(capture.Get("expected")))
		}
	}
}

func TestNativeMediaReadRetainsTheOriginalOutcomeAcrossOwnerReplacement(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	var pending *j.Object
	effect := func(_ context.Context, action, user string, args any) (any, error) {
		if action == "mediaBreathing" {
			return []any{}, nil
		}
		if action != "domainObservations" {
			t.Fatalf("Unexpected callback: %s", action)
		}
		fields := objectValue(args)
		if fields.Get("lookupCall") != nil {
			if pending == nil {
				return j.New("active", []any{}), nil
			}
			return j.New("active", []any{pending}), nil
		}
		if value := objectValue(fields.Get("pending")); value != nil {
			pending = j.Clone(value).(*j.Object)
		}
		return nil, nil
	}
	h := New(root, app, "user-1", effect)
	t.Cleanup(h.Close)
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader("original"), media.Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1000); err != nil {
		t.Fatal(err)
	}
	fields := j.New("callId", "media-read-receipt")
	reply := h.InvokeTool(context.Background(), "user-1", "media_get", j.New("id", "saved"), fields)
	if reply.Get("error") != nil || objectValue(reply.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(reply)))
	}
	if _, err := h.media.Run(media.Record{"op": "update", "directory": directory, "id": "saved", "patch": media.Record{"filename": "newer.txt"}}); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", effect)
	t.Cleanup(replacement.Close)
	recovered := replacement.InvokeTool(context.Background(), "user-1", "media_get", j.New("id", "missing"), fields)
	if !j.DeepEqual(recovered.Get("result"), reply.Get("result")) {
		t.Fatalf("Lost original result: %s != %s", j.Encode(recovered), j.Encode(reply))
	}
}

func TestMediaReadRejectsAReplacementCatalogAndRecoversItsOriginalDirectory(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader("original"), media.Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1000); err != nil {
		t.Fatal(err)
	}
	request := j.New("op", "media_list", "args", j.New(), "context", j.New("presetFiles", []any{}))
	if reply := h.mediaTool(context.Background(), "user-1", request); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := os.Rename(directory, directory+"-held"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if reply := h.mediaTool(context.Background(), "user-1", request); reply.Get("error") == nil {
		t.Fatal("Replacement catalog became an authoritative empty library", string(j.Encode(reply)))
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory+"-held", directory); err != nil {
		t.Fatal(err)
	}
	if reply := h.mediaTool(context.Background(), "user-1", request); reply.Get("error") != nil || objectValue(objectValue(reply.Get("result")).Get("data")).Get("total") != float64(1) {
		t.Fatal("Original library did not recover", string(j.Encode(reply)))
	}
}

func TestMediaToolsDoNotTurnAPresetReadFailureIntoEmptyResults(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, args := range []*j.Object{j.New(), j.New("id", "breathing:calm.wav")} {
		h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
			if action == "domainObservations" {
				return nil, nil
			}
			return j.New("error", "Original preset storage is unavailable"), nil
		})
		t.Cleanup(h.Close)
		name := "media_list"
		if args.Has("id") {
			name = "media_get"
		}
		reply := h.mediaTool(context.Background(), "user-1", j.New("op", name, "args", args))
		if reply.Get("error") != "Original preset storage is unavailable" {
			t.Fatalf("%s reported success or empty data: %s", name, j.Encode(reply))
		}
	}
}
