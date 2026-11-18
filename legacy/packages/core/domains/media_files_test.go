package domains

import (
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMultipartUploadsRetainFileSelectionNamesAndTypes(t *testing.T) {
	for _, sample := range []struct {
		name, declared, sources, prefix, mime, source string
		status                                        int
	}{
		{"notes.txt", "application/octet-stream", "generated", "", "text/plain; charset=utf-8", "upload", 201},
		{"  notes.txt  ", "application/octet-stream", "camera", "", "text/plain; charset=utf-8", "camera", 201},
		{"photo.png", "", "camera", "", "text/plain", "camera", 201},
		{"data.bin", "Text/Plain; Charset=UTF-8", "", "", "text/plain; charset=utf-8", "upload", 201},
		{"data.bin", "image/png;κ=x", "", "", "application/octet-stream", "upload", 201},
		{"data.bin", "text/pla\x7fin", "", "", "application/octet-stream", "upload", 201},
		{"data.bin", "text/pla\x01in", "", "", "application/octet-stream", "upload", 201},
		{"data.bin", "text/pla\x00in", "", "", "application/octet-stream", "upload", 201},
		{"a\xff.txt", "", "", "", "text/plain; charset=utf-8", "upload", 201},
		{"../private.txt", "", "", "", "", "", 400},
		{"notes.txt", "", "", "--b\r\nContent-Disposition: form-data; name=\"file\"\r\n\r\nfirst string\r\n", "", "", 400},
	} {
		t.Run(fmt.Sprintf("%s %s %s", sample.name, sample.declared, sample.prefix), func(t *testing.T) {
			root := t.TempDir()
			h := New(root, root, "user-1", nil)
			defer h.Close()
			body := sample.prefix + "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + sample.name + "\"\r\n"
			if sample.declared != "" {
				body += "Content-Type: " + sample.declared + "\r\n"
			}
			const content = "bytes\nContent-Type: text/pl\x7fain\n--b-other\nContent-Type: text/pl\x01ain\n"
			body += "\r\n" + content + "\r\n--b\r\nContent-Disposition: form-data; name=\"source\"\r\n\r\n" + sample.sources + "\r\n--b--\r\n"
			r := httptest.NewRequest("POST", "/api/assets", strings.NewReader(body))
			r.Header.Set("Content-Type", "multipart/form-data; boundary=b")
			w := httptest.NewRecorder()
			if !h.Serve(w, r, "user-1", false) || w.Code != sample.status {
				t.Fatalf("Multipart result: %d %s", w.Code, w.Body.String())
			}
			if sample.status != 201 {
				return
			}
			value, err := j.Decode(w.Body.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			asset := objectValue(value)
			if asset.Get("mimeType") != sample.mime || asset.Get("source") != sample.source {
				t.Fatalf("File type/origin changed: %s", w.Body.String())
			}
			if sample.name == "a\xff.txt" && asset.Get("filename") != "a�.txt" {
				t.Fatal("Node's UTF8 replacement was lost", w.Body.String())
			}
			row, err := h.media.Run(media.Record{"op": "get", "directory": filepath.Join(root, "users", "user-1", "assets"), "id": asset.Get("id")})
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(filepath.Join(root, "users", "user-1", "assets", stringValue(row.(media.Record)["storageKey"])))
			if err != nil || string(data) != content {
				t.Fatal("Multipart normalization changed file contents", err)
			}
		})
	}
}

func TestAttachmentBodyHonorsBothStreamingLimits(t *testing.T) {
	for _, limit := range []int64{32 * 1024 * 1024, 512 * 1024 * 1024} {
		// Exercise the real byte counter without publishing a half-gigabyte
		// fixture; HTTP publication/partial cleanup is covered at application level.
		reader := &attachmentBody{Reader: io.LimitReader(repeatedMediaBytes{}, limit+1), remaining: limit, message: "over limit"}
		count, err := io.Copy(io.Discard, reader)
		if count != limit || err == nil || err.Error() != "over limit" {
			t.Fatalf("Streaming limit %d: %d %v", limit, count, err)
		}
	}
}

func TestMultipartTransferEncodingMatchesRequestFormData(t *testing.T) {
	for _, sample := range []struct{ encoding, encoded, expected string }{
		{"base64", "aGVsbG8=", "hello"},
		{"base64", "aGV$sbG8", "hello"},
		{"base64", "aGVsbG8_", "hello?"},
		{"base64", "YQ===", "a"},
		{"base64", "YQŁ==", "a\x00"},
		{"base64", "řQ==", "a"},
		{"base64", "YQ😀Yg==", "a"},
		{"BASE64", "aGVsbG8=", "aGVsbG8="},
		{"quoted-printable", "h=65llo", "h=65llo"},
		{"binary", "hello", "hello"},
	} {
		t.Run(sample.encoding+sample.encoded, func(t *testing.T) {
			root := t.TempDir()
			h := New(root, root, "user-1", nil)
			defer h.Close()
			body := "--boundary123\r\nContent-Disposition: form-data; name=\"file\"; filename=\"data.bin\"\r\nContent-Transfer-Encoding: " + sample.encoding + "\r\n\r\n" + sample.encoded + "\r\n--boundary123\r\nContent-Disposition: form-data; name=\"source\"\r\nContent-Transfer-Encoding: base64\r\n\r\nY2FtZXJh\r\n--boundary123--\r\n"
			r := httptest.NewRequest("POST", "/api/assets", strings.NewReader(body))
			r.Header.Set("Content-Type", "multipart/form-data; boundary=boundary123")
			w := httptest.NewRecorder()
			h.Serve(w, r, "user-1", false)
			if w.Code != 201 {
				t.Fatal(w.Code, w.Body.String())
			}
			value, _ := j.Decode(w.Body.Bytes())
			asset := objectValue(value)
			if asset.Get("source") != "camera" {
				t.Fatal("The form field transfer encoding was lost", w.Body.String())
			}
			row, err := h.media.Run(media.Record{"op": "get", "directory": filepath.Join(root, "users", "user-1", "assets"), "id": asset.Get("id")})
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(filepath.Join(root, "users", "user-1", "assets", stringValue(row.(media.Record)["storageKey"])))
			if err != nil || string(data) != sample.expected {
				t.Fatalf("FormData transfer encoding changed: %q %v", data, err)
			}
		})
	}
}

type repeatedMediaBytes struct{}

func (repeatedMediaBytes) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}
