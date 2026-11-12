package media

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

type boundedRead struct {
	io.Reader
	t *testing.T
}

func (r boundedRead) Read(p []byte) (int, error) {
	if len(p) > 32768 {
		r.t.Fatalf("whole-file recovery requested %d bytes", len(p))
	}
	return r.Reader.Read(p)
}

func TestRetainedFileStreamRecoveryIsIncrementalAndPreservesMetadata(t *testing.T) {
	c := NewCatalog(t.TempDir())
	data := bytes.Repeat([]byte{0, 128, 0, 64}, 1024*1024)
	opts := Record{"id": "recording", "filename": "microphone.wav", "mimeType": "audio/wav", "source": "tool", "stream": true, "recover": true}
	first, err := c.Publish(bytes.NewReader(data), opts, 123)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c.Update("recording", Record{"description": "Keep this description"}); err != nil {
		t.Fatal(err)
	}
	row, err := NewCatalog(c.Directory).Publish(boundedRead{bytes.NewReader(data), t}, opts, 999)
	if err != nil || row["description"] != "Keep this description" || number(row["createdAt"]) != number(first["createdAt"]) {
		t.Fatalf("recovery changed receipt: %v %v", row, err)
	}
	data[len(data)-1]++
	if _, err = c.Publish(boundedRead{bytes.NewReader(data), t}, opts, 1000); !errors.Is(err, os.ErrExist) {
		t.Fatalf("conflicting retained file accepted: %v", err)
	}
	if _, err = c.Publish(bytes.NewReader(data[:len(data)-1]), opts, 1000); !errors.Is(err, os.ErrExist) {
		t.Fatalf("shortened retained file accepted: %v", err)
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

func TestBufferedPublicationRecoversWithoutReplacingBytesOrMetadataEdits(t *testing.T) {
	restoreIO(t)
	c := NewCatalog(t.TempDir())
	opts := Record{"id": "retained", "filename": "result.txt", "mimeType": "text/plain", "source": "tool", "buffer": true, "recover": true, "provenance": Record{"tool": "fixture"}}
	syncFile = failDirectorySync
	_, err := c.Publish(bytes.NewBufferString("Produced once"), opts, 123)
	var published *PublishedError
	if !errors.As(err, &published) {
		t.Fatal(err)
	}
	syncFile = (*os.File).Sync
	if _, err = c.Update("retained", Record{"description": "Keep this edit", "filename": "renamed.txt"}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(c.Directory, "retained.txt")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	recovered, err := NewCatalog(c.Directory).Publish(bytes.NewBufferString("Produced once"), opts, 999)
	if err != nil {
		t.Fatal(err)
	}
	if recovered["description"] != "Keep this edit" || recovered["filename"] != "renamed.txt" || number(recovered["createdAt"]) != 123 {
		t.Fatal(recovered)
	}
	after, err := os.Stat(path)
	if err != nil || !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("Retained asset bytes were rewritten", err)
	}
	entries, err := os.ReadDir(c.Directory)
	if err != nil || len(entries) != 2 {
		t.Fatal("Duplicate publication", entries, err)
	}
	if _, err = c.Publish(bytes.NewBufferString("Different result"), opts, 1000); !errors.Is(err, os.ErrExist) {
		t.Fatalf("Conflicting bytes were accepted: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "Produced once" {
		t.Fatal("Original bytes were damaged", err)
	}
}

func TestBufferedRecoveryCompletesMetadataAfterAReceivedUpload(t *testing.T) {
	c := NewCatalog(t.TempDir())
	opts := Record{"id": "retained", "filename": "result.txt", "mimeType": "text/plain", "source": "tool", "buffer": true, "recover": true}
	path := filepath.Join(c.Directory, "retained.txt")
	if err := os.WriteFile(path, []byte("Produced once"), 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := c.Publish(bytes.NewBufferString("Produced once"), opts, 123)
	if err != nil || recovered["id"] != "retained" {
		t.Fatal(recovered, err)
	}
	if err := os.WriteFile(filepath.Join(c.Directory, "retained.meta.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = c.Publish(bytes.NewBufferString("Produced once"), opts, 123); err == nil {
		t.Fatal("Damaged metadata was treated as absent")
	}
	data, err := os.ReadFile(filepath.Join(c.Directory, "retained.meta.json"))
	if err != nil || string(data) != "damaged" {
		t.Fatal("Damaged metadata was overwritten", err)
	}
}

func TestRetainedPublicationResumesOnlyUncommittedMatchingPrefixes(t *testing.T) {
	for _, protection := range []string{"none", "mismatch", "metadata", "hardlink"} {
		t.Run(protection, func(t *testing.T) {
			c := NewCatalog(t.TempDir())
			data := bytes.Repeat([]byte("retained bytes α"), 12000)
			prefix := data[:45001]
			if protection == "mismatch" {
				prefix = append([]byte("different"), prefix...)
			}
			path := filepath.Join(c.Directory, "resume.txt")
			if err := os.WriteFile(path, prefix, 0600); err != nil {
				t.Fatal(err)
			}
			if protection == "metadata" {
				if err := os.WriteFile(filepath.Join(c.Directory, "resume.meta.json"), []byte("damaged accepted metadata"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if protection == "hardlink" {
				if err := os.Link(path, filepath.Join(c.Directory, "other.txt")); err != nil {
					t.Fatal(err)
				}
			}
			options := Record{"id": "resume", "filename": "result.txt", "mimeType": "text/plain", "buffer": true, "recover": true}
			result, err := c.Publish(boundedRead{bytes.NewReader(data), t}, options, 123)
			actual, readErr := os.ReadFile(path)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if protection == "none" {
				if err != nil || !bytes.Equal(actual, data) || number(result["sizeBytes"]) != float64(len(data)) {
					t.Fatalf("Prefix did not recover: %v %v", result, err)
				}
			} else if err == nil || !bytes.Equal(actual, prefix) {
				t.Fatalf("Protected bytes changed: %s %v", protection, err)
			}
		})
	}
}

func TestLibraryDetailsExposeResolvedSettingsWithoutSnapshotsOrPrivateInputs(t *testing.T) {
	adapter := Record{"filename": "selected.safetensors", "strength": 1, "description": "catalog prose", "source": Record{"sha256": "digest"}}
	settings := Record{"prompt": "Expanded prompt", "model": "selected-model", "seed": -1, "width": 1024, "height": 1024, "adapters": []any{adapter}, "alt": "image", "operation": "generate"}
	parameters := Record{"prompt": "Original prompt", "seed": 42, "private_path": "/private/reference.png", "image_generation": Record{"settings": settings, "pipeline": Record{"sources": "source code"}}, "weights": Record{"model": "digest"}, "image_recipe": Record{"models": "all models"}}
	provenance := Record{"tool": "generate_image", "prompt": "Expanded prompt", "job_id": "internal", "parameters": parameters}
	record := Record{"id": "image", "filename": "image.png", "mimeType": "image/png", "provenance": provenance}
	request := object(LibraryDetails(record, false)["generationRequest"])
	if request["prompt"] != "Expanded prompt" || request["seed"] != 42 || request["width"] != 1024 || request["model"] != "selected-model" {
		t.Fatal("effective generation settings were lost", request)
	}
	if len(request) != 6 || len(object(request["adapters"].([]any)[0])) != 2 {
		t.Fatal("request includes execution snapshots or adapter catalogue metadata", request)
	}
	object(request["adapters"].([]any)[0])["strength"] = 0
	if adapter["strength"] != 1 || settings["seed"] != -1 {
		t.Fatal("details modified stored generation inputs")
	}
	shared := object(LibraryDetails(record, true)["generationRequest"])
	if len(shared) != 1 || shared["prompt"] != "Expanded prompt" {
		t.Fatal("shared media exposed private generation inputs", shared)
	}
	if object(LibraryDetails(Record{"id": "upload"}, false)["generationRequest"]) != nil {
		t.Fatal("uploaded media invented generation settings")
	}
	video := generationSettings(Record{"prompt": "Video prompt", "parameters": Record{"seed": 8, "fps": 24, "duration_seconds": 5, "width": 1024, "image_recipe": Record{}}})
	if len(video) != 5 || video["fps"] != 24 || video["prompt"] != "Video prompt" {
		t.Fatal("video settings were omitted or mixed with recipe snapshots", video)
	}
}
