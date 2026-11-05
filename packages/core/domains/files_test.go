package domains

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"mime/multipart"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOwnerFileStreamRetainsBytesSymlinkPolicyAndProfileIsolation(t *testing.T) {
	root := t.TempDir()
	for _, user := range []string{"user-1", "other"} {
		if err := os.MkdirAll(filepath.Join(root, "users", user), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "users", user, "clip.mp4"), []byte{0, 255, 1, 2}, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("clip.mp4", filepath.Join(root, "users/user-1/alias-α.mp4")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../other/clip.mp4", filepath.Join(root, "users/user-1/foreign.mp4")); err != nil {
		t.Fatal(err)
	}
	h := New(root, root, "user-1", nil)
	for _, path := range []string{"users/user-1/clip.mp4", "users/user-1/alias-α.mp4"} {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("GET", "/_clara/domains/file?"+url.Values{"path": {path}, "user": {"user-1"}}.Encode(), nil), "", true)
		if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), []byte{0, 255, 1, 2}) {
			t.Fatal(w.Code, w.Body.String())
		}
		if w.Header().Get("Content-Type") != "video/mp4" || w.Header().Get("Content-Length") != "4" {
			t.Fatal(w.Header())
		}
		filename, err := base64.StdEncoding.DecodeString(w.Header().Get("X-Clara-Filename"))
		if err != nil || string(filename) != filepath.Base(path) {
			t.Fatalf("filename changed: %q %v", filename, err)
		}
	}
	for _, path := range []string{"users/other/clip.mp4", "users/user-1/foreign.mp4"} {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("GET", "/_clara/domains/file?"+url.Values{"path": {path}, "user": {"user-1"}}.Encode(), nil), "", true)
		if w.Code != 400 {
			t.Fatal("foreign file was exposed", w.Code, w.Body.String())
		}
	}
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", "/_clara/domains/file?path=users/user-1/clip.mp4", nil), "user-1", false)
	if w.Code != 401 {
		t.Fatal("public request could open private byte channel", w.Code)
	}
}

func TestMultipartUploadMatchesCapturedFetchFormData(t *testing.T) {
	data, err := os.ReadFile("testdata/multipart-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples []struct {
		Label, Body string
		Files       []struct{ Path, Data string }
		Status      int
	}
	if err := json.Unmarshal(data, &samples); err != nil {
		t.Fatal(err)
	}
	for _, sample := range samples {
		t.Run(sample.Label, func(t *testing.T) {
			root := t.TempDir()
			h := New(root, root, "user-1", nil)
			defer h.Close()
			data, err := base64.StdEncoding.DecodeString(sample.Body)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/files/upload", bytes.NewReader(data))
			r.Header.Set("Content-Type", "multipart/form-data; boundary=capture")
			w := httptest.NewRecorder()
			h.Serve(w, r, "user-1", false)
			if w.Code != sample.Status {
				t.Fatalf("got %d %s, want %d", w.Code, w.Body.String(), sample.Status)
			}
			if w.Code != 201 {
				return
			}
			var saved struct{ Files []struct{ Path string } }
			if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil {
				t.Fatal(err)
			}
			if len(saved.Files) != len(sample.Files) {
				t.Fatal(w.Body.String())
			}
			for index, file := range sample.Files {
				if saved.Files[index].Path != file.Path {
					t.Fatalf("upload path changed: %s, want %s", saved.Files[index].Path, file.Path)
				}
				data, err := os.ReadFile(filepath.Join(root, file.Path))
				if err != nil || base64.StdEncoding.EncodeToString(data) != file.Data {
					t.Fatalf("upload bytes changed: %q %v", data, err)
				}
			}
		})
	}
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	r := httptest.NewRequest("POST", "/api/files/upload", strings.NewReader("files=plain-text"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	h.Serve(w, r, "user-1", false)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "files are required") {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestCreateCollisionReportsTheAuthorizedNormalizedPath(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "notes"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notes/a.txt"), []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, root, "user-1", nil)
	defer h.Close()
	for _, path := range []string{" @/notes//a.txt ", `notes\a.txt`} {
		body, _ := json.Marshal(map[string]string{"action": "file", "path": path, "content": "collision"})
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("POST", "/api/files", bytes.NewReader(body)), "user-1", false)
		var result struct{ Message string }
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if w.Code != 400 || result.Message != "EEXIST: file already exists, open '"+filepath.Join(root, "notes/a.txt")+"'" {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "notes/a.txt")); err != nil || string(data) != "original" {
		t.Fatal("collision changed existing file", string(data), err)
	}
}

func TestFileHTTPProtectsAuthRecordsAndPublicationStages(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, root, "user-1", nil)
	defer h.Close()
	for _, name := range []string{"auth.json", "paired-devices.json", "users.initialized", "security.initialized", ".write-credentials.tmp"} {
		path := "shared/" + name
		if err := os.WriteFile(filepath.Join(root, path), []byte("private sentinel"), 0600); err != nil {
			t.Fatal(err)
		}
		alias := "alias-" + name
		if err := os.Symlink(path, filepath.Join(root, alias)); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{path, alias} {
			for _, endpoint := range []string{"/api/files/content", "/api/files/raw", "/_clara/domains/file"} {
				w := httptest.NewRecorder()
				h.Serve(w, httptest.NewRequest("GET", endpoint+"?"+url.Values{"path": {path}, "user": {"user-1"}}.Encode(), nil), "user-1", endpoint == "/_clara/domains/file")
				if w.Code != 400 || strings.Contains(w.Body.String(), "private sentinel") {
					t.Fatalf("protected file exposed: %s %s: %d %s", endpoint, path, w.Code, w.Body.String())
				}
			}
		}
		var data bytes.Buffer
		form := multipart.NewWriter(&data)
		if err := form.WriteField("path", "shared"); err != nil {
			t.Fatal(err)
		}
		file, err := form.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write([]byte("replacement")); err != nil {
			t.Fatal(err)
		}
		if err := form.Close(); err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/files/upload", &data)
		r.Header.Set("Content-Type", form.FormDataContentType())
		w := httptest.NewRecorder()
		h.Serve(w, r, "user-1", false)
		if w.Code < 400 {
			t.Fatal("protected upload accepted", name, w.Code, w.Body.String())
		}
		if data, err := os.ReadFile(filepath.Join(root, path)); err != nil || string(data) != "private sentinel" {
			t.Fatalf("rejected upload changed %s: %q %v", path, data, err)
		}
	}
}
