package media

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestPhoneContainerSignaturesAndWebPHeadersKeepDimensionsAndDamageBoundaries(t *testing.T) {
	for _, kind := range []string{"avif", "heic"} {
		data := make([]byte, 32)
		binary.BigEndian.PutUint32(data, 24)
		copy(data[4:], "ftyp"+kind)
		if got := Sniff(data); got != "image/"+kind {
			t.Fatal("phone container was identified by declared extension", kind, got)
		}
	}
	for _, kind := range []string{"VP8X", "VP8L", "VP8 "} {
		data := make([]byte, 30)
		copy(data, "RIFF")
		binary.LittleEndian.PutUint32(data[4:], 22)
		copy(data[8:], "WEBP"+kind)
		binary.LittleEndian.PutUint32(data[16:], 10)
		switch kind {
		case "VP8X":
			data[24], data[25], data[27], data[28] = 127, 2, 223, 1
		case "VP8L":
			data[20] = 0x2f
			binary.LittleEndian.PutUint32(data[21:], 639|(479<<14))
		case "VP8 ":
			copy(data[23:], []byte{0x9d, 1, 0x2a})
			binary.LittleEndian.PutUint16(data[26:], 640)
			binary.LittleEndian.PutUint16(data[28:], 480)
		}
		got := Dimensions(data, "image/webp")
		if number(got["width"]) != 640 || number(got["height"]) != 480 {
			t.Fatal("WebP dimensions lost", kind, got)
		}
		if damaged := Dimensions(data[:25], "image/webp"); damaged["width"] != nil || damaged["height"] != nil {
			t.Fatal("truncated header invented dimensions", kind, damaged)
		}
	}
}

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
		{"retained attachment reuse", "reuse-asset", true, float64(9)},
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
	parameters := Record{"prompt": "Original prompt", "seed": 42, "private_path": "/private/reference.png", "model": settings["model"], "width": settings["width"], "height": settings["height"], "adapters": settings["adapters"], "weights": Record{"model": "digest"}, "image_recipe": Record{"models": "all models"}}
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

type assetSource func([]byte) (int, error)

func (read assetSource) Read(p []byte) (int, error) { return read(p) }

func TestPublicationOpensDestinationBeforeReadingAndPreservesSourceFailure(t *testing.T) {
	for _, mode := range []string{"complete", "invalid", "source-failure"} {
		t.Run(mode, func(t *testing.T) {
			owner, directory := NewOwner(), t.TempDir()
			id := "ready"
			if mode == "invalid" {
				id = "../bad"
			}
			reads := 0
			failure := errors.New("original source failure")
			input := assetSource(func(p []byte) (int, error) {
				reads++
				if _, err := os.Stat(filepath.Join(directory, "ready.txt")); err != nil {
					t.Fatal("destination was not admitted before reading source", err)
				}
				if reads == 1 {
					return copy(p, "streamed"), nil
				}
				if mode == "source-failure" {
					return 0, failure
				}
				return 0, io.EOF
			})
			row, err := owner.Publish(directory, input, Record{"id": id, "filename": "ready.txt", "mimeType": "text/plain", "stream": true}, 123)
			switch mode {
			case "complete":
				if err != nil || row["id"] != "ready" || number(row["sizeBytes"]) != 8 {
					t.Fatal("streamed publication lost identity", row, err)
				}
			case "invalid":
				if err == nil || reads != 0 {
					t.Fatal("rejected destination consumed source", reads, err)
				}
			case "source-failure":
				if !errors.Is(err, failure) {
					t.Fatal("source failure was replaced", err)
				}
				entries, readErr := os.ReadDir(directory)
				if readErr != nil || len(entries) != 0 {
					t.Fatal("incomplete publication remained", entries, readErr)
				}
			}
		})
	}
}

func TestRecordedMediaPromptAndAdaptersKeepOnlySelectedPublicSettings(t *testing.T) {
	if RequestedPrompt(Record{"tool": "edit_image", "prompt": "Make the sky blue\n\nArt Deco watercolor style", "parameters": Record{"instruction": "Make the sky blue"}}) != "Make the sky blue" {
		t.Fatal("expanded prompt replaced requested edit")
	}
	style := Record{"id": "ink", "name": "Ink wash", "filename": "ink.safetensors", "strength": 0.8, "source": Record{"secret": "PRIVATE"}}
	want := []any{Record{"id": "ink", "name": "Ink wash", "filename": "ink.safetensors", "strength": 0.8}, Record{"name": "identity.safetensors", "filename": "identity.safetensors", "strength": 0.7}}
	got := RecordedAdapters(Record{"tool": "generate_image", "parameters": Record{"adapters": []any{style, Record{"id": "disabled", "strength": 0}, nil}, "style": style, "reid": Record{"filename": "identity.safetensors", "strength": 0.7, "private_context": "PRIVATE"}}})
	left, err := encode(got)
	if err != nil {
		t.Fatal(err)
	}
	right, err := encode(want)
	if err != nil {
		t.Fatal(err)
	}
	if string(left) != string(right) {
		t.Fatal("adapter selection or private projection changed", string(left))
	}
	if got := RecordedAdapters(Record{"tool": "generate_image", "parameters": Record{"style": style}}); len(list(got)) != 1 {
		t.Fatal("style-only settings lost", got)
	}
	if got := RecordedAdapters(Record{"tool": "generate_image", "parameters": Record{"adapters": []any{}}}); got == nil || len(list(got)) != 0 {
		t.Fatal("explicit empty adapters lost", got)
	}
	if got := RecordedAdapters(Record{"tool": "generate_image"}); got != nil {
		t.Fatal("missing settings invented adapters", got)
	}
}

func TestReuseRefreshesAuthoredMetadataBeforeSelectingAnIdentity(t *testing.T) {
	for _, change := range []string{"added", "edited"} {
		t.Run(change, func(t *testing.T) {
			c := NewCatalog(t.TempDir())
			pixels := []byte("same image bytes")
			initial, mime := pixels, "image/png"
			if change == "added" {
				initial, mime = []byte("seed"), "text/plain"
			}
			seed, err := c.Publish(bytes.NewReader(initial), Record{"id": "seed", "filename": "seed.png", "mimeType": mime, "buffer": true}, 1000)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := c.List(1000); err != nil {
				t.Fatal(err)
			}
			id, key := "seed", text(seed["storageKey"])
			if change == "added" {
				id, key = "external", "external.png"
			}
			row := cloneRecord(seed)
			sum := sha256.Sum256(pixels)
			row["id"], row["storageKey"], row["mimeType"], row["sizeBytes"], row["sha256"] = id, key, "image/png", float64(len(pixels)), hex.EncodeToString(sum[:])
			row["filename"], row["description"], row["tags"] = "External name.png", "External description", []any{"external-tag"}
			metadata, err := encode(row)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(c.Directory, key), pixels, 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(c.Directory, id+".meta.json"), metadata, 0600); err != nil {
				t.Fatal(err)
			}
			reused, err := c.Reuse(pixels, Record{"id": "must-not-import", "filename": "imported.png", "mimeType": "image/png", "buffer": true}, filepath.Join(c.Directory, key), 1000)
			if err != nil || reused["id"] != id || reused["description"] != "External description" || text(reused["filename"]) != "External name.png" {
				t.Fatal("authored metadata lost at identity selection", reused, err)
			}
			if _, err := os.Stat(filepath.Join(c.Directory, "must-not-import.meta.json")); !os.IsNotExist(err) {
				t.Fatal("authored identity duplicated", err)
			}
		})
	}
}
