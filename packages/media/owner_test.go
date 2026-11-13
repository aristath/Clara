package media

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
)

func TestOwnerSlowUploadDoesNotBlockReads(t *testing.T) {
	o, directory := NewOwner(), t.TempDir()
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	finished := make(chan error, 1)
	go func() {
		_, err := o.Publish(directory, reader, Record{"id": "upload", "filename": "clip.mp4", "mimeType": "video/mp4"}, 1)
		finished <- err
	}()
	// The synchronous pipe write proves the publisher reached the body reader.
	if _, err := writer.Write([]byte("video")); err != nil {
		t.Fatal(err)
	}
	read := make(chan error, 1)
	go func() {
		rows, err := o.Visible(Record{"directory": directory, "owner": "user-1", "now": 1}, "")
		if err == nil && len(rows) != 0 {
			t.Errorf("Incomplete upload became visible: %v", rows)
		}
		read <- err
	}()
	select {
	case err := <-read:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Slow upload blocked catalogue reads")
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	rows, err := o.Visible(Record{"directory": directory, "owner": "user-1", "now": 2}, "upload")
	if err != nil || len(rows) != 1 {
		t.Fatalf("Published upload unavailable: %v %v", rows, err)
	}
}

func TestOwnerConcurrentPublicationAndMetadata(t *testing.T) {
	o, directory := NewOwner(), t.TempDir()
	var work sync.WaitGroup
	for _, id := range []string{"first", "second", "third"} {
		work.Go(func() {
			_, err := o.Publish(directory, strings.NewReader(id), Record{"id": id, "filename": id + ".txt", "mimeType": "text/plain"}, 1)
			if err != nil {
				t.Error(err)
				return
			}
			_, err = o.Run(Record{"op": "update", "directory": directory, "id": id, "patch": Record{"description": "saved"}})
			if err != nil {
				t.Error(err)
			}
		})
	}
	work.Wait()
	rows, err := o.Visible(Record{"directory": directory, "now": 2}, "")
	if err != nil || len(rows) != 3 {
		t.Fatalf("Catalogue: %v %v", rows, err)
	}
	for _, row := range rows {
		if row.Record["description"] != "saved" {
			t.Fatalf("Lost metadata: %v", row)
		}
	}
}

func TestOwnerProcessingUsesPublishedCatalogue(t *testing.T) {
	o, directory := NewOwner(), t.TempDir()
	if _, err := o.Publish(directory, strings.NewReader("original"), Record{"id": "image", "filename": "image.png", "mimeType": "image/png"}, 1); err != nil {
		t.Fatal(err)
	}
	value, err := o.Process(context.Background(), Record{"op": "image-data-url", "directory": directory, "id": "image", "workspace": filepath.Join(os.TempDir(), "clara-media-owner-read")}, nil, func(process.Event) bool { return true })
	if err != nil || value != "data:image/png;base64,b3JpZ2luYWw=" {
		t.Fatalf("Published source was not used: %v %v", value, err)
	}
	if _, err := o.Run(Record{"op": "update", "directory": directory, "id": "image", "patch": Record{"mimeType": "image/webp"}}); err != nil {
		t.Fatal(err)
	}
	value, err = o.Process(context.Background(), Record{"op": "image-data-url", "directory": directory, "id": "image", "workspace": filepath.Join(os.TempDir(), "clara-media-owner-read")}, nil, func(process.Event) bool { return true })
	if err != nil || value != "data:image/webp;base64,b3JpZ2luYWw=" {
		t.Fatalf("Processing used stale metadata: %v %v", value, err)
	}
}

func TestOwnerRestoresOriginalDirectory(t *testing.T) {
	o := NewOwner()
	directory := filepath.Join(t.TempDir(), "assets")
	if _, err := o.Publish(directory, strings.NewReader("original"), Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	replacement := NewOwner()
	replacement.Observe(o.Checkpoint())
	old := directory + "-original"
	if err := os.Rename(directory, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := replacement.Run(Record{"op": "visible", "directory": directory, "now": 2000}); err == nil {
		t.Fatal("Replacement directory became empty authoritative storage")
	}
	if _, err := replacement.Publish(directory, strings.NewReader("wrong"), Record{"id": "new", "filename": "new.txt", "mimeType": "text/plain"}, 2); err == nil {
		t.Fatal("Published into replacement storage")
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(old, directory); err != nil {
		t.Fatal(err)
	}
	rows, err := replacement.Visible(Record{"directory": directory, "now": 3000}, "")
	if err != nil || len(rows) != 1 {
		t.Fatalf("Restored storage did not recover: %v %v", rows, err)
	}
}

func TestOwnerPreflightOnlyChecksSharedStorageWhenNeeded(t *testing.T) {
	o, root := NewOwner(), t.TempDir()
	directory, shared := filepath.Join(root, "owned"), filepath.Join(root, "shared")
	if _, err := o.Publish(directory, strings.NewReader("owned bytes"), Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(directory, shared); err != nil {
		t.Fatal(err)
	}
	q := Record{"op": "asset", "id": "saved", "directory": directory, "sharedDirectory": shared}
	if err := o.Prepare(q); err != nil {
		t.Fatal("Unused shared store blocked an owned read", err)
	}
	if row, err := o.Run(q); err != nil || row.(Record)["id"] != "saved" {
		t.Fatal("Owned asset unavailable", row, err)
	}
	q["op"], q["value"] = "asset-update", Record{"description": "edited"}
	if err := o.Prepare(q); err != nil {
		t.Fatal("Unused shared store blocked an owned edit", err)
	}
	if row, err := o.Run(q); err != nil || row.(Record)["description"] != "edited" {
		t.Fatal("Owned edit failed", row, err)
	}
	q["id"] = "missing"
	if err := o.Prepare(q); err == nil {
		t.Fatal("A required unusable shared store was accepted")
	}
}

func TestMediaMetadataPublicationStaysAnchoredDuringDirectoryReplacement(t *testing.T) {
	for _, operation := range []string{"create", "update"} {
		t.Run(operation, func(t *testing.T) {
			restoreIO(t)
			o := NewOwner()
			directory := filepath.Join(t.TempDir(), "assets")
			opts := Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain", "recover": true}
			if operation == "update" {
				if _, err := o.Publish(directory, strings.NewReader("produced once"), opts, 1); err != nil {
					t.Fatal(err)
				}
			}
			moved, stage := false, ""
			held := directory + "-original"
			syncFile = func(file *os.File) error {
				if !moved && storage.IsTemporaryName(filepath.Base(file.Name())) {
					moved, stage = true, filepath.Base(file.Name())
					if err := os.Rename(directory, held); err != nil {
						return err
					}
					if err := os.Mkdir(directory, 0700); err != nil {
						return err
					}
					for _, name := range []string{"saved.txt", "saved.meta.json", stage} {
						if err := os.WriteFile(filepath.Join(directory, name), []byte("foreign replacement"), 0600); err != nil {
							return err
						}
					}
				}
				return file.Sync()
			}
			var err error
			if operation == "create" {
				_, err = o.Publish(directory, strings.NewReader("produced once"), opts, 1)
			} else {
				_, err = o.Run(Record{"op": "update", "directory": directory, "id": "saved", "patch": Record{"description": "accepted edit"}})
			}
			var published *PublishedError
			if !moved || !errors.As(err, &published) || !errors.Is(err, syscall.ESTALE) {
				t.Fatalf("Original publication was not retained distinctly: %v", err)
			}
			for _, name := range []string{"saved.txt", "saved.meta.json", stage} {
				data, err := os.ReadFile(filepath.Join(directory, name))
				if err != nil || string(data) != "foreign replacement" {
					t.Fatalf("Replacement tree changed during metadata publication: %s %q %v", name, data, err)
				}
			}
			entries, err := os.ReadDir(held)
			if err != nil || len(entries) != 2 {
				t.Fatal("Original metadata staging was not cleaned up", entries, err)
			}
			if err := os.RemoveAll(directory); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(held, directory); err != nil {
				t.Fatal(err)
			}
			recovered, err := o.Publish(directory, strings.NewReader("produced once"), opts, 999)
			if err != nil || number(recovered["createdAt"]) != 1 {
				t.Fatal("Accepted original publication did not recover", recovered, err)
			}
			if operation == "update" && recovered["description"] != "accepted edit" {
				t.Fatal("Accepted edit was lost", recovered)
			}
		})
	}
}

func TestOwnerPublicationStaysBoundToOriginalDirectory(t *testing.T) {
	for _, mode := range []string{"new", "accepted", "prefix"} {
		t.Run(mode, func(t *testing.T) {
			o := NewOwner()
			directory := filepath.Join(t.TempDir(), "assets")
			if err := os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			opts := Record{"id": "saved", "filename": "result.txt", "mimeType": "text/plain", "recover": true}
			const produced = "produced once"
			var metadata []byte
			if mode == "accepted" {
				if _, err := o.Publish(directory, strings.NewReader(produced), opts, 1); err != nil {
					t.Fatal(err)
				}
				if _, err := o.Run(Record{"op": "update", "directory": directory, "id": "saved", "patch": Record{"description": "keep this edit"}}); err != nil {
					t.Fatal(err)
				}
				metadata, _ = os.ReadFile(filepath.Join(directory, "saved.meta.json"))
			} else if mode == "prefix" {
				if err := os.WriteFile(filepath.Join(directory, "saved.txt"), []byte("produced"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			reader, writer := io.Pipe()
			defer reader.Close()
			defer writer.Close()
			finished := make(chan error, 1)
			go func() {
				_, err := o.Publish(directory, reader, opts, 2)
				finished <- err
			}()
			// Publication has opened its byte file before requesting the input.
			if _, err := writer.Write([]byte(produced)); err != nil {
				t.Fatal(err)
			}
			held := directory + "-original"
			if err := os.Rename(directory, held); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"saved.txt", "saved.meta.json"} {
				if err := os.WriteFile(filepath.Join(directory, name), []byte("foreign replacement"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			writer.Close()
			if err := <-finished; !errors.Is(err, syscall.ESTALE) {
				t.Fatalf("Replacement storage was accepted: %v", err)
			}
			for _, name := range []string{"saved.txt", "saved.meta.json"} {
				data, err := os.ReadFile(filepath.Join(directory, name))
				if err != nil || string(data) != "foreign replacement" {
					t.Fatalf("Replacement file changed: %s %q %v", name, data, err)
				}
			}
			if mode == "new" {
				if _, err := os.Stat(filepath.Join(held, "saved.txt")); !os.IsNotExist(err) {
					t.Fatalf("Uncommitted upload was not cleaned up: %v", err)
				}
			} else if data, err := os.ReadFile(filepath.Join(held, "saved.txt")); err != nil || string(data) != produced {
				t.Fatalf("Original retained bytes changed: %q %v", data, err)
			}
			if err := os.RemoveAll(directory); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(held, directory); err != nil {
				t.Fatal(err)
			}
			recovered, err := o.Publish(directory, strings.NewReader(produced), opts, 3)
			if err != nil || recovered["id"] != "saved" {
				t.Fatalf("Original publication did not recover: %v %v", recovered, err)
			}
			if mode == "accepted" {
				data, err := os.ReadFile(filepath.Join(directory, "saved.meta.json"))
				if err != nil || string(data) != string(metadata) {
					t.Fatalf("Accepted metadata was rewritten: %q %v", data, err)
				}
			}
		})
	}
}

func TestOwnerDeletionRetriesFinalFlush(t *testing.T) {
	restoreIO(t)
	o, users := NewOwner(), t.TempDir()
	directory := filepath.Join(users, "user-1", "assets")
	if _, err := o.Publish(directory, strings.NewReader("bytes"), Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	q := Record{"directory": directory, "usersDirectory": users, "id": "saved", "now": 2000, "references": Record{"assets": []any{}, "pending": ""}, "op": "begin-delete"}
	value, err := o.Run(q)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := encode(value)
	var deletion Record
	if err := decode(data, &deletion); err != nil {
		t.Fatal(err)
	}
	q["op"], q["deletion"] = "finish-delete", deletion
	failed, confirmed := false, false
	metadata := filepath.Join(directory, "saved.meta.json")
	syncFile = func(f *os.File) error {
		info, err := f.Stat()
		if err == nil && info.IsDir() && filepath.Clean(f.Name()) == directory {
			if _, err := os.Stat(metadata); os.IsNotExist(err) {
				if !failed {
					failed = true
					return errors.New("Final unlink flush interrupted")
				}
				confirmed = true
			}
		}
		return f.Sync()
	}
	if _, err := o.Run(q); err == nil || !failed {
		t.Fatalf("Fault was not exercised: %v", err)
	}
	if _, err := os.Stat(filepath.Join(directory, ".deletions", "saved.json")); err != nil {
		t.Fatal("Deletion intent was lost", err)
	}
	if _, err := o.Run(q); err != nil {
		t.Fatal("Deletion failed to recover", err)
	}
	if !confirmed {
		t.Fatal("Retry did not confirm the interrupted flush")
	}
	q["op"] = "complete-delete"
	if _, err := o.Run(q); err != nil {
		t.Fatal(err)
	}
	reopened := NewOwner()
	reopened.Observe(o.Checkpoint())
	rows, err := reopened.Visible(Record{"directory": directory, "now": 3000}, "")
	if err != nil || len(rows) != 0 {
		t.Fatalf("Legitimate deletion became unavailable storage: %v %v", rows, err)
	}
}

func TestConcurrentPatchesKeepIndependentMetadataOnTheSameAsset(t *testing.T) {
	owner, directory := NewOwner(), t.TempDir()
	if _, err := owner.Publish(directory, strings.NewReader("original"), Record{"id": "image", "filename": "image.png", "mimeType": "image/png", "provenance": Record{"futureField": false}}, 1); err != nil {
		t.Fatal(err)
	}
	var work sync.WaitGroup
	for _, patch := range []Record{{"filename": "renamed.png"}, {"description": "Standing", "people": []any{}}, {"tags": []any{"calm"}}} {
		work.Go(func() {
			if _, err := owner.Run(Record{"op": "update", "directory": directory, "id": "image", "patch": patch}); err != nil {
				t.Error(err)
			}
		})
	}
	work.Wait()
	value, err := owner.Run(Record{"op": "get", "directory": directory, "id": "image"})
	if err != nil {
		t.Fatal(err)
	}
	row := value.(Record)
	bytes, err := os.ReadFile(filepath.Join(directory, "image.png"))
	if err != nil || row["filename"] != "renamed.png" || row["description"] != "Standing" || len(list(row["people"])) != 0 || text(list(row["tags"])[0]) != "calm" || object(row["provenance"])["futureField"] != false || string(bytes) != "original" {
		t.Fatal("concurrent patch lost metadata or changed bytes", row, err)
	}
}
