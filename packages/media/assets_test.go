package media

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func TestExtensionsRetainDotfileBehavior(t *testing.T) {
	for name, want := range map[string]string{".gitignore": "", "..": "", "...": ".", "photo.JPG": ".JPG", "a.tar.gz": ".gz", ".hidden.json": ".json"} {
		if got := filenameExtension(name); got != want {
			t.Errorf("%s: %s != %s", name, got, want)
		}
	}
}
func TestBufferedDimensionsCanFollowLargeMetadata(t *testing.T) {
	data := []byte{0xff, 0xd8}
	for i := 0; i < 3; i++ {
		segment := make([]byte, 32769)
		segment[0] = 0xff
		segment[1] = 0xe1
		binary.BigEndian.PutUint16(segment[2:], 32767)
		data = append(data, segment...)
	}
	data = append(data, []byte{0xff, 0xc0, 0, 17, 8, 0, 7, 0, 9, 3, 0}...)
	for _, mode := range []struct {
		name, op string
		buffer   bool
		width    any
	}{
		{"buffered", "", true, float64(9)},
		{"streamed", "", false, nil},
		{"JSON reuse buffered", "reuse", true, float64(9)},
	} {
		t.Run(mode.name, func(t *testing.T) {
			engine := NewEngine()
			directory := t.TempDir()
			opts := Record{"id": "image", "filename": "image.jpg", "mimeType": "image/jpeg", "buffer": mode.buffer}
			var r Record
			var err error
			if mode.op == "" {
				r, err = engine.Catalog(directory).Publish(bytes.NewReader(data), opts, 123)
			} else {
				value, e := engine.Run(Record{"op": mode.op, "directory": directory, "now": 123, "data": base64.StdEncoding.EncodeToString(data), "options": opts})
				r, err = object(value), e
			}
			if err != nil {
				t.Fatal(err)
			}
			if mode.width == nil {
				if r["width"] != nil || r["height"] != nil {
					t.Fatal(r)
				}
			} else if number(r["width"]) != mode.width || number(r["height"]) != 7 {
				t.Fatal(r)
			}
		})
	}
}
func TestReusePreservesIdentityAndSkipsMissingBytes(t *testing.T) {
	c := NewCatalog(t.TempDir())
	opts := Record{"id": "old", "filename": "old.png", "mimeType": "image/png", "source": "upload", "buffer": true}
	r, err := c.Publish(bytes.NewBufferString("same"), opts, 1)
	if err != nil {
		t.Fatal(err)
	}
	opts["id"] = "new"
	opts["filename"] = "new.png"
	reused, err := c.Reuse([]byte("same"), opts, "", 2)
	if err != nil || text(reused["id"]) != text(r["id"]) {
		t.Fatal(reused, err)
	}
	os.Remove(filepath.Join(c.Directory, "old.png"))
	fresh, err := c.Reuse([]byte("same"), opts, "", 3)
	if err != nil || text(fresh["id"]) != "new" {
		t.Fatal(fresh, err)
	}
}
