package domains

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeMediaHTTPMatchesActualTSPredecessor(t *testing.T) {
	var fixture struct {
		Now   float64
		Steps []struct {
			Method, Path string
			Body         any
			Headers      map[string]string
			Result       struct {
				Status  int
				Headers map[string]string
				Body    any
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
	var observed any
	h := New(root, root, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			if args != nil {
				observed = args
			}
			return observed, nil
		}
		if action == "mediaBreathing" && objectValue(args).Get("op") == "list" {
			return []any{}, nil
		}
		t.Fatalf("Unexpected retained effect: %s %s %v", action, user, args)
		return nil, nil
	})
	defer h.Close()
	seedMediaHTTPFixture(t, h.media, filepath.Join(root, "users", "user-1", "assets"), fixture.Now)
	for _, step := range fixture.Steps {
		t.Run(step.Method+" "+step.Path+step.Headers["range"], func(t *testing.T) {
			var raw string
			if step.Body != nil {
				data, _ := json.Marshal(step.Body)
				raw = string(data)
			}
			r := httptest.NewRequest(step.Method, step.Path, strings.NewReader(raw))
			// Preserve escaped segment separators as the application's URI adapter does.
			r.URL.Path = r.URL.EscapedPath()
			for key, value := range step.Headers {
				r.Header.Set(key, value)
			}
			w := httptest.NewRecorder()
			if !h.Serve(w, r, "user-1", false) {
				t.Fatal("Native handler did not own predecessor route")
			}
			if w.Code != step.Result.Status {
				t.Fatalf("Status %d != %d; %s", w.Code, step.Result.Status, w.Body.String())
			}
			if step.Result.Headers != nil {
				actual := map[string]string{}
				for key, values := range w.Header() {
					actual[strings.ToLower(key)] = strings.Join(values, ", ")
				}
				if !reflect.DeepEqual(actual, step.Result.Headers) {
					t.Fatalf("Headers: %v != %v", actual, step.Result.Headers)
				}
			}
			if body, ok := step.Result.Body.(map[string]any); ok && body["base64"] != nil {
				if base64.StdEncoding.EncodeToString(w.Body.Bytes()) != body["base64"] {
					t.Fatal("Response bytes differ")
				}
				return
			}
			if w.Code == 416 {
				if w.Body.Len() != 0 {
					t.Fatal("Invalid range returned a body")
				}
				return
			}
			var actual any
			if err := json.Unmarshal(w.Body.Bytes(), &actual); err != nil {
				t.Fatalf("JSON: %s %v", w.Body.String(), err)
			}
			if !reflect.DeepEqual(actual, step.Result.Body) {
				t.Fatalf("Response %s != %s", w.Body.String(), j.MapText(step.Result.Body))
			}
		})
	}
	if len(fixture.Steps) != 46 {
		t.Fatal("Predecessor scenario was truncated")
	}
}
