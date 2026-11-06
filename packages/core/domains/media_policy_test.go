package domains

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
)

func TestMediaPolicyMatchesActualTSHTTPPredecessor(t *testing.T) {
	var fixture struct {
		Now   float64
		Steps []struct {
			Method, Path string
			Body         any
			Result       struct {
				Status int
				Body   any
			}
		}
	}
	data, err := os.ReadFile("testdata/media-http-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	o, directory := media.NewOwner(), t.TempDir()
	seedMediaHTTPFixture(t, o, directory, fixture.Now)
	matched := 0
	for _, step := range fixture.Steps {
		if step.Method == "GET" && (step.Path == "/api/assets/notes?meta=1" || step.Path == "/api/assets/photo?meta=1" || step.Path == "/api/media/photo?meta=1") {
			id := "notes"
			if strings.Contains(step.Path, "photo") {
				id = "photo"
			}
			value, err := o.Run(media.Record{"op": "get", "directory": directory, "id": id})
			if err != nil {
				t.Fatal(err)
			}
			record := value.(media.Record)
			actual := media.AssetFromRecord(record, false)
			if strings.HasPrefix(step.Path, "/api/media/") {
				actual = media.LibraryDetails(record, false)
			}
			assertMediaCapture(t, actual, step.Result.Body, step.Path)
			matched++
		}
		if step.Method != "PATCH" {
			continue
		}
		patch, err := media.ValidateUpdate(step.Body)
		if step.Result.Status == 400 {
			message := step.Result.Body.(map[string]any)["message"]
			if err == nil || err.Error() != message {
				t.Fatalf("Validation: %v != %v", err, message)
			}
		} else {
			if err != nil {
				t.Fatal(err)
			}
			value, err := o.Run(media.Record{"op": "update", "directory": directory, "id": "notes", "patch": patch})
			if err != nil {
				t.Fatal(err)
			}
			assertMediaCapture(t, media.AssetFromRecord(value.(media.Record), false), step.Result.Body, step.Path)
		}
		matched++
	}
	if matched != 8 {
		t.Fatalf("Only replayed %d policy captures", matched)
	}
}

func assertMediaCapture(t *testing.T, actual, expected any, path string) {
	t.Helper()
	encoded, err := json.Marshal(actual)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err = json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded, expected) {
		t.Fatalf("%s: %s != %v", path, encoded, expected)
	}
}

func seedMediaHTTPFixture(t *testing.T, o *media.Owner, directory string, now float64) {
	t.Helper()
	for _, seed := range []struct {
		content string
		options media.Record
	}{
		{"Hello α world\n", media.Record{"id": "notes", "filename": "Notes α.txt", "mimeType": "text/plain; charset=utf-8", "source": "upload", "buffer": true}},
		{"image bytes", media.Record{"id": "photo", "filename": "Portrait's (1).png", "mimeType": "image/png", "source": "tool", "buffer": true, "provenance": media.Record{"tool": "generate_image", "prompt": "Expanded prompt", "job_id": "private-job", "session_id": "private-session", "parameters": media.Record{"prompt": "Original prompt", "adapters": []any{media.Record{"id": "style", "name": "Ink", "strength": 0.7}, media.Record{"id": "style", "name": "Ink", "strength": 0.7}, media.Record{"id": "disabled", "strength": 0}}}}}},
	} {
		if _, err := o.Publish(directory, strings.NewReader(seed.content), seed.options, now); err != nil {
			t.Fatal(err)
		}
	}
}
