package media

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func imageReferenceRecord() Record {
	hash := sha256.Sum256([]byte("controlled image"))
	return Record{"id": "app-image", "filename": "image.png", "mimeType": "image/png", "sizeBytes": 16, "sha256": fmt.Sprintf("%x", hash), "width": 64, "height": 64, "source": "tool", "createdAt": 1, "description": "A vase", "people": []any{}, "tags": []any{}, "provenance": Record{"tool": "generate_image"}, "imageApp": Record{"jobId": "accepted-image", "linkId": "client-link"}}
}

func TestImageReferenceRetainsMetadataWithoutCopyingFilesAndCannotResurrect(t *testing.T) {
	directory := t.TempDir()
	c := NewCatalog(directory)
	record := imageReferenceRecord()
	if _, err := c.RegisterImageReference(record); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RegisterImageReference(record); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 1 || entries[0].Name() != "app-image.meta.json" {
		t.Fatal("Reference publication created an image copy", entries, err)
	}
	row, err := NewCatalog(directory).Get("app-image")
	if err != nil || row == nil {
		t.Fatal(err)
	}
	backend := backend(row)
	if backend.Kind != "image-reference" || backend.ID != "client-link" {
		t.Fatal("Deletion would target the image instead of its retention link")
	}
	if _, err := c.Delete("app-image"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RegisterImageReference(record); err == nil {
		t.Fatal("Deleted publication was resurrected")
	}
	if _, err := os.Stat(filepath.Join(directory, "app-image.meta.json")); !os.IsNotExist(err) {
		t.Fatal("Deleted reference sidecar returned")
	}
}

func TestSlowImageSourceDoesNotBlockLocalMediaAndHonorsVisibility(t *testing.T) {
	owner := NewOwner()
	directory := t.TempDir()
	record := imageReferenceRecord()
	if _, err := owner.Run(Record{"op": "register-image-reference", "directory": directory, "record": record}); err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	owner.ImageSource = func(ctx context.Context, r Record) (*os.File, error) {
		close(started)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
		}
		file, writer, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		go func() { writer.Write([]byte("controlled image")); writer.Close() }()
		return file, nil
	}
	done := make(chan error, 1)
	go func() {
		source, err := owner.OpenSource(t.Context(), Record{"directory": directory}, "app-image")
		if err == nil {
			defer source.Close()
			data, e := io.ReadAll(source.File)
			err = e
			if string(data) != "controlled image" {
				err = fmt.Errorf("Wrong source bytes")
			}
		}
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("Remote source did not start")
	}
	reads := make(chan error, 1)
	go func() {
		rows, err := owner.Visible(Record{"directory": directory}, "")
		if err == nil && len(rows) != 1 {
			err = fmt.Errorf("Reference missing")
		}
		reads <- err
	}()
	select {
	case err := <-reads:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("Network read held the catalogue lock")
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	source, err := owner.OpenSource(t.Context(), Record{"directory": t.TempDir()}, "app-image")
	if err != nil || source != nil {
		t.Fatal("Another profile gained access to the referenced image")
	}
}

func TestDamagedImageReferenceCannotBecomeALocalAsset(t *testing.T) {
	directory := t.TempDir()
	catalog := NewCatalog(directory)
	original := imageReferenceRecord()
	healthy := imageReferenceRecord()
	healthy["id"] = "healthy-image"
	for _, record := range []Record{original, healthy} {
		if _, err := catalog.RegisterImageReference(record); err != nil {
			t.Fatal(err)
		}
	}
	damaged := cloneRecord(original)
	damaged["storageKey"] = "unrelated.png"
	damaged["imageApp"] = Record{"jobId": "accepted-image", "linkId": ""}
	path := filepath.Join(directory, "app-image.meta.json")
	raw, err := json.Marshal(damaged)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := catalog.List(1000)
	if err != nil || len(rows) != 1 || rows[0]["id"] != "healthy-image" {
		t.Fatal("Damaged reference changed owners or blocked healthy media", rows, err)
	}
	raw, err = json.Marshal(original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := catalog.Get("app-image")
	if err != nil || recovered == nil || backend(recovered).Kind != "image-reference" {
		t.Fatal("Repair lost original reference ownership", recovered, err)
	}
}
