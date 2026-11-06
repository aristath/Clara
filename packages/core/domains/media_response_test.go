package domains

import (
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
)

func TestMediaStreamingMatchesActualTSHTTPPredecessor(t *testing.T) {
	var fixture struct {
		Steps []struct {
			Method, Path string
			Headers      map[string]string
			Result       struct {
				Status  int
				Headers map[string]string
				Body    json.RawMessage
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
	root := t.TempDir()
	files := map[string]string{"notes": "Hello α world\n", "photo": "image bytes"}
	for id, content := range files {
		if err := os.WriteFile(filepath.Join(root, id), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	matched := 0
	for _, step := range fixture.Steps {
		var expected struct {
			Base64 *string `json:"base64"`
		}
		_ = json.Unmarshal(step.Result.Body, &expected)
		if step.Method != "GET" || (!strings.HasPrefix(step.Path, "/api/assets/notes") && !strings.HasPrefix(step.Path, "/api/assets/photo")) || (step.Result.Status != 416 && expected.Base64 == nil) {
			continue
		}
		t.Run(step.Path+step.Headers["range"], func(t *testing.T) {
			request := httptest.NewRequest("GET", step.Path, nil)
			for key, value := range step.Headers {
				request.Header.Set(key, value)
			}
			id := filepath.Base(request.URL.Path)
			asset := media.Record{"filename": "Notes α.txt", "mimeType": "text/plain; charset=utf-8"}
			if id == "photo" {
				asset = media.Record{"filename": "Portrait's (1).png", "mimeType": "image/png"}
			}
			response := httptest.NewRecorder()
			if err := streamMedia(response, request, asset, filepath.Join(root, id), request.URL.Query().Get("download") == "1"); err != nil {
				t.Fatal(err)
			}
			if response.Code != step.Result.Status {
				t.Fatalf("Status: %d != %d", response.Code, step.Result.Status)
			}
			actual := map[string]string{}
			for key, values := range response.Header() {
				actual[strings.ToLower(key)] = strings.Join(values, ", ")
			}
			if !reflect.DeepEqual(actual, step.Result.Headers) {
				t.Fatalf("Headers: %v != %v", actual, step.Result.Headers)
			}
			if expected.Base64 != nil && base64.StdEncoding.EncodeToString(response.Body.Bytes()) != *expected.Base64 {
				t.Fatal("Bytes differ from actual TS response")
			}
		})
		matched++
	}
	if matched < 14 {
		t.Fatalf("Only replayed %d stream captures", matched)
	}
}
