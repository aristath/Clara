package domains

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	instructions "github.com/aristath/go-instructions"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestHTTPBoundaryMatchesCapturedFetchAndHonoBehavior(t *testing.T) {
	data, err := os.ReadFile("testdata/http-boundary.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Routes []struct {
			Method, Path, ID string
			Status           int
		}
		Bodies []struct {
			Hex, Error string
			Value      json.RawMessage
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	for _, sample := range fixture.Routes {
		if sample.ID != "" {
			id, err := instructions.SanitizeID(sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			directory := filepath.Join(root, "data/skills", id)
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "SKILL.md"), []byte("body"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, sample := range fixture.Routes {
		t.Run(sample.Method+" "+sample.Path, func(t *testing.T) {
			r := httptest.NewRequest(sample.Method, "/", nil)
			// Core's auth middleware supplies the captured Hono-normalized path.
			r.URL.Path = sample.Path
			w := httptest.NewRecorder()
			owned := h.Serve(w, r, "user-1", false)
			if !owned {
				w.WriteHeader(404)
			}
			if w.Code != sample.Status {
				t.Fatalf("got %d %s, want %d", w.Code, w.Body.String(), sample.Status)
			}
			if sample.ID != "" {
				value, err := j.Decode(w.Body.Bytes())
				id, _ := instructions.SanitizeID(sample.ID)
				if err != nil || value.(*j.Object).Get("id") != id {
					t.Fatalf("dynamic segment changed: %s %v", w.Body.String(), err)
				}
			}
		})
	}
	for _, sample := range fixture.Bodies {
		data, err := hex.DecodeString(sample.Hex)
		if err != nil {
			t.Fatal(err)
		}
		value, err := readBody(httptest.NewRequest("POST", "/api/files", bytes.NewReader(data)))
		if sample.Error != "" {
			if err == nil || err.Error() != sample.Error {
				t.Fatalf("invalid Fetch body: %v", err)
			}
		} else {
			expected, decodeError := j.Decode(sample.Value)
			if err != nil || decodeError != nil || string(j.Encode(value)) != string(j.Encode(expected)) {
				t.Fatalf("Fetch body changed: %s %v, want %s", j.Encode(value), err, sample.Value)
			}
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", false) }))
	defer server.Close()
	response, err := http.Head(server.URL + "/api/settings")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if response.StatusCode != 200 || err != nil || len(body) != 0 {
		t.Fatalf("HEAD fallback changed: %d %q %v", response.StatusCode, body, err)
	}
}

func TestFileActionValidationPreservesExistingErrorPrecedence(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	for _, sample := range []struct{ Body, Error string }{
		{`{}`, "action must be a string"},
		{`{"action":"unsupported"}`, "Unsupported file action"},
		{`{"action":"mkdir"}`, "path must be a string"},
	} {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("POST", "/api/files", bytes.NewBufferString(sample.Body)), "user-1", false)
		value, err := j.Decode(w.Body.Bytes())
		if w.Code != 400 || err != nil || value.(*j.Object).Get("message") != sample.Error {
			t.Fatalf("file action validation changed: %d %s %v", w.Code, w.Body.String(), err)
		}
	}
}

func TestSkillEditorRejectsInvalidFieldsBeforeChangingStorage(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	for _, sample := range []struct{ Method, Path, Body, Message string }{
		{"POST", "/api/skills", `{"name":{"bad":true}}`, "name must be a string"},
		{"PUT", "/api/skills/skill", `{"name":"Skill","content":"body","disabled":"yes"}`, "disabled must be a boolean"},
	} {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest(sample.Method, sample.Path, bytes.NewBufferString(sample.Body)), "user-1", false)
		value, err := j.Decode(w.Body.Bytes())
		if err != nil || w.Code != 400 || value.(*j.Object).Get("message") != sample.Message {
			t.Fatalf("invalid skill fields changed behavior: %d %s %v", w.Code, w.Body.String(), err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "skills")); !os.IsNotExist(err) {
		t.Fatal("invalid skill fields created files")
	}
}
