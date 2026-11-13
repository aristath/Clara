package domains

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"mime/multipart"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPublicUploadsPreserveBytesProfilePathsAndFilenameBoundary(t *testing.T) {
	t.Parallel()
	h, _ := nativeAutomationFixture(t)
	upload := func(filename, mime string, data []byte) *j.Object {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/chat/attachments", bytes.NewReader(data))
		r.Header.Set("Content-Type", mime)
		r.Header.Set("X-Clara-Filename", url.PathEscape(filename))
		w := httptest.NewRecorder()
		if !h.Serve(w, r, "user-1", false) || w.Code != 201 {
			t.Fatal("upload", w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return objectValue(value)
	}
	for _, row := range []struct{ name, mime string }{{"animation.gif", "image/gif"}, {"report.pdf", "application/pdf"}, {"clip.mp4", "video/mp4"}, {"recording.m4a", "audio/mp4"}, {"notes.txt", "text/plain; charset=utf-8"}, {"data.bin", "application/octet-stream"}} {
		data := []byte("first chunksecond chunk")
		part := upload(row.name, row.mime, data)
		uri := stringValue(part.Get("uri"))
		path := filepath.Join(h.root, strings.TrimPrefix(uri, "@/"))
		saved, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(saved, data) || !strings.HasPrefix(uri, "@/users/user-1/assets/") || part.Get("label") != row.name || part.Get("mimeType") != row.mime || part.Get("sizeBytes") != float64(len(data)) || part.Get("untrusted") != true {
			t.Fatal("upload bytes or source scope changed", string(j.Encode(part)), err)
		}
		files, err := os.ReadDir(filepath.Dir(path))
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, file := range files {
			if !strings.HasSuffix(file.Name(), ".meta.json") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(filepath.Dir(path), file.Name()))
			if err != nil {
				t.Fatal(err)
			}
			value, err := j.Decode(raw)
			if err != nil {
				t.Fatal(err)
			}
			record := objectValue(value)
			if record.Get("filename") == row.name {
				found = true
				if record.Get("sha256") != fmt.Sprintf("%x", sha256.Sum256(data)) || record.Get("source") != "upload" {
					t.Fatal("canonical upload metadata changed", string(raw))
				}
			}
		}
		if !found {
			t.Fatal("upload has no canonical metadata")
		}
		q := url.Values{"path": []string{uri}, "user": []string{"user-1"}}
		foreign := nativePlaybookRequest(t, h, "GET", "/api/chat/media?"+q.Encode(), "", "user-2", false)
		if foreign.Code != 403 {
			t.Fatal("workspace media crossed profiles", foreign.Code, foreign.Body.String())
		}
	}
	filename := strings.Repeat("a", 239) + "😀"
	for _, mime := range []string{"image/png", "application/octet-stream"} {
		part := upload(filename, mime, []byte("bytes"))
		if mime == "image/png" {
			if part.Get("filename") != strings.Repeat("a", 239)+"�" {
				t.Fatal("saved UTF16 filename boundary changed", string(j.Encode(part)))
			}
		} else {
			expected := j.FromUnits(append(j.CodeUnits(strings.Repeat("a", 239)), 0xd83d))
			if part.Get("label") != expected {
				t.Fatal("external upload label changed", string(j.Encode(part)))
			}
		}
	}
	if _, err := os.Stat(filepath.Join(h.root, "Incoming")); !os.IsNotExist(err) {
		t.Fatal("upload created a second workspace source", err)
	}
}

func TestPublicAVIFUploadsNormalizeOnceIntoCanonicalAssetOwner(t *testing.T) {
	t.Parallel()
	h, _ := codecOwner(t, t.TempDir(), editableContextApp(t))
	runtimePath := filepath.Join(h.appRoot, "data/runtime.json")
	raw, err := os.ReadFile(runtimePath)
	if err != nil {
		t.Fatal(err)
	}
	config, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(objectValue(config).Get("media")).Merge(j.New("ffmpeg", "/usr/bin/ffmpeg", "ffprobe", "/usr/bin/ffprobe"))
	if err := os.WriteFile(runtimePath, j.Encode(config), 0600); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile("../../media/testdata/processing/source.avif")
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"attachment", "multipart"} {
		path, mime := "/api/chat/attachments", "image/avif"
		payload := data
		if mode == "multipart" {
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			file, err := writer.CreatePart(textproto.MIMEHeader{"Content-Disposition": {`form-data; name="file"; filename="photo.avif"`}, "Content-Type": {"image/avif"}})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := file.Write(data); err != nil {
				t.Fatal(err)
			}
			if err := writer.WriteField("source", "camera"); err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			path, mime, payload = "/api/assets", writer.FormDataContentType(), body.Bytes()
		}
		r := httptest.NewRequest("POST", path, bytes.NewReader(payload))
		r.Header.Set("Content-Type", mime)
		r.Header.Set("X-Clara-Filename", "photo.avif")
		w := httptest.NewRecorder()
		if !h.Serve(w, r, "user-1", false) || w.Code != 201 {
			t.Fatal("normalization", mode, w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		part := objectValue(value)
		id := part.Get("assetId")
		if id == nil {
			id = part.Get("id")
		}
		if part.Get("mimeType") != "image/png" || part.Get("filename") != "photo.png" {
			t.Fatal("normalization contract changed", mode, string(j.Encode(part)))
		}
		q := h.mediaScope("user-1")
		q["op"], q["id"] = "asset-path", id
		actual, err := h.media.Run(q)
		if err != nil {
			t.Fatal(err)
		}
		normalized, err := os.ReadFile(stringValue(actual))
		if err != nil || len(normalized) < 8 || !bytes.Equal(normalized[:8], []byte{137, 80, 78, 71, 13, 10, 26, 10}) {
			t.Fatal("asset bytes not normalized", err)
		}
		metadata, err := os.ReadFile(filepath.Join(filepath.Dir(stringValue(actual)), stringValue(id)+".meta.json"))
		if err != nil {
			t.Fatal(err)
		}
		record, err := j.Decode(metadata)
		asset := objectValue(record)
		source := "upload"
		if mode == "multipart" {
			source = "camera"
		}
		if err != nil || asset.Get("source") != source || asset.Get("sizeBytes") != float64(len(normalized)) || asset.Get("sha256") != fmt.Sprintf("%x", sha256.Sum256(normalized)) {
			t.Fatal("normalized canonical metadata differs", mode, string(j.Encode(asset)), err)
		}
	}
}
