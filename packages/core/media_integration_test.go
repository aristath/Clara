package core

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

type mediaFailingBody struct{ sent bool }

func (b *mediaFailingBody) Read(p []byte) (int, error) {
	if b.sent {
		return 0, fmt.Errorf("upload interrupted")
	}
	b.sent = true
	return copy(p, "partial bytes"), nil
}

type mediaZeroBody struct{}

func (mediaZeroBody) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func TestMediaApplicationOwnsUploadsRangesAndTrustedProfileAccess(t *testing.T) {
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_clara/effects" {
			t.Error("Native media request fell through to legacy")
			http.Error(w, "unexpected legacy route", 502)
			return
		}
		authJSON(w, 200, j.New("value", nil))
	}))
	defer legacy.Close()
	upstream, _ := url.Parse(legacy.URL)
	root := t.TempDir()
	app := NewApplication(root, t.TempDir(), "user-1", credential(t), upstream, upstream)
	defer app.Close()
	if reply := app.authentication.owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "user-1", "label", "John"), j.New("id", "user-2", "label", "Mary")})); reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	cookies := map[string]string{}
	for _, user := range []string{"user-1", "user-2"} {
		login := nativeRequest(app, "POST", "/api/auth/login", fmt.Sprintf(`{"userId":%q,"pin":"0000"}`, user), "")
		if login.Code != 200 {
			t.Fatal(login.Code, login.Body.String())
		}
		cookies[user] = responseCookie(login)
	}
	do := func(method, path string, body io.Reader, headers map[string]string, peer string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, "http://public.example"+path, body)
		r.RemoteAddr = peer + ":5555"
		for key, value := range headers {
			r.Header.Set(key, value)
		}
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		return w
	}
	uploadHeaders := map[string]string{"Cookie": cookies["user-2"], "Content-Type": "video/mp4", "X-Clara-Filename": "clip.mp4"}
	if anonymous := do("POST", "/api/chat/attachments", strings.NewReader("private"), nil, "192.0.2.1"); anonymous.Code != 401 {
		t.Fatal("Anonymous upload admitted", anonymous.Code)
	}
	upload := do("POST", "/api/chat/attachments", strings.NewReader("private video"), uploadHeaders, "192.0.2.1")
	if upload.Code != 201 {
		t.Fatal(upload.Code, upload.Body.String())
	}
	value, err := j.Decode(upload.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	part := obj(value)
	uri, _ := part.Get("uri").(string)
	if !strings.HasPrefix(uri, "@/users/user-2/assets/") || part.Get("untrusted") != true || part.Get("sizeBytes") != float64(13) {
		t.Fatal(upload.Body.String())
	}
	files, _ := os.ReadDir(filepath.Join(root, "users", "user-2", "assets"))
	var id string
	for _, file := range files {
		if strings.HasSuffix(file.Name(), ".meta.json") {
			id = strings.TrimSuffix(file.Name(), ".meta.json")
		}
	}
	if id == "" {
		t.Fatal("Upload has no canonical metadata")
	}
	read := do("GET", "/api/assets/"+id, nil, map[string]string{"Cookie": cookies["user-2"], "Range": "bytes=1-4"}, "192.0.2.1")
	if read.Code != 206 || read.Body.String() != "riva" || read.Header().Get("Content-Range") != "bytes 1-4/13" {
		t.Fatal(read.Code, read.Header(), read.Body.String())
	}
	if other := do("GET", "/api/assets/"+id, nil, map[string]string{"Cookie": cookies["user-1"]}, "192.0.2.1"); other.Code != 404 {
		t.Fatal("Asset crossed profiles", other.Code)
	}
	path := "/api/chat/media?" + url.Values{"user": {"user-2"}, "path": {uri}}.Encode()
	for _, sample := range []struct {
		peer    string
		headers map[string]string
		status  int
	}{
		{"127.0.0.1", nil, 200},
		{"127.0.0.1", map[string]string{"Cookie": cookies["user-1"]}, 403},
		{"127.0.0.1", map[string]string{"Cookie": ""}, 403},
		{"192.0.2.1", map[string]string{"Cookie": cookies["user-1"], "X-Clara-Local-Service-Request": "1"}, 403},
		{"192.0.2.1", map[string]string{"X-Clara-Service-Token": "fixture-key"}, 403},
	} {
		result := do("GET", path, nil, sample.headers, sample.peer)
		if result.Code != sample.status {
			t.Fatalf("Media scope %s %v: %d %s", sample.peer, sample.headers, result.Code, result.Body.String())
		}
		if result.Code == 200 && (result.Body.String() != "private video" || result.Header().Get("Cache-Control") != "private, max-age=300") {
			t.Fatal("Local inference bytes changed", result.Body.String())
		}
	}
	before, _ := os.ReadDir(filepath.Join(root, "users", "user-2", "assets"))
	for _, sample := range []struct {
		body   io.Reader
		status int
	}{{&mediaFailingBody{}, 500}, {io.LimitReader(mediaZeroBody{}, 32*1024*1024+1), 413}} {
		headers := map[string]string{"Cookie": cookies["user-2"], "Content-Type": "image/gif", "X-Clara-Filename": "animation.gif"}
		result := do("POST", "/api/chat/attachments", sample.body, headers, "192.0.2.1")
		if result.Code != sample.status {
			t.Fatal("Interrupted/oversized stream accepted", result.Code, result.Body.String())
		}
		after, _ := os.ReadDir(filepath.Join(root, "users", "user-2", "assets"))
		if len(after) != len(before) {
			t.Fatal("Incomplete upload left bytes or metadata", after)
		}
	}
	result := do("POST", "/api/assets", io.LimitReader(mediaZeroBody{}, 50*1024*1024+1), map[string]string{"Cookie": cookies["user-2"], "Content-Type": "multipart/form-data; boundary=valid-boundary"}, "192.0.2.1")
	if result.Code != 413 || !strings.Contains(result.Body.String(), "Payload Too Large") {
		t.Fatal("Unknown-length multipart upload lost the global limit response", result.Code, result.Body.String())
	}
	for _, sample := range []struct {
		filename string
		size     int64
		message  string
	}{{"image.png", 32*1024*1024 + 1, "Image attachments may be up to 32 MiB"}, {"movie.mp4", 512*1024*1024 + 1, "Attachments may be up to 512 MiB"}} {
		body := &mediaFailingBody{}
		result := do("POST", "/api/chat/attachments", body, map[string]string{"Cookie": cookies["user-2"], "Content-Type": "application/octet-stream", "X-Clara-Filename": sample.filename, "Content-Length": fmt.Sprint(sample.size)}, "192.0.2.1")
		if result.Code != 413 || body.sent || !strings.Contains(result.Body.String(), sample.message) {
			t.Fatal("Advertised cap did not precede body consumption", result.Code, result.Body.String())
		}
	}
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=")
	var form bytes.Buffer
	writer := multipart.NewWriter(&form)
	file, _ := writer.CreatePart(textproto.MIMEHeader{"Content-Disposition": {`form-data; name="file"; filename="photo.png"`}, "Content-Type": {"application/octet-stream"}})
	_, _ = file.Write(png)
	_ = writer.WriteField("source", "camera")
	_ = writer.Close()
	result = do("POST", "/api/assets", &form, map[string]string{"Cookie": cookies["user-2"], "Content-Type": writer.FormDataContentType()}, "192.0.2.1")
	value, _ = j.Decode(result.Body.Bytes())
	if result.Code != 201 || obj(value).Get("mimeType") != "image/png" || obj(value).Get("source") != "camera" || obj(value).Get("width") != float64(1) {
		t.Fatal("Multipart image behavior changed", result.Code, result.Body.String())
	}
}
