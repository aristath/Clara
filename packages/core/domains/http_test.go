package domains

import (
	"bytes"

	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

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
