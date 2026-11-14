package media

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
)

func TestOpenedSourcePreservesBytesAndLegacySymlinksThroughDirectoryMove(t *testing.T) {
	for _, linked := range []bool{false, true} {
		t.Run(map[bool]string{false: "regular", true: "linked"}[linked], func(t *testing.T) {
			base, owner := t.TempDir(), NewOwner()
			directory := filepath.Join(base, "assets")
			if _, err := owner.Publish(directory, strings.NewReader("original"), Record{"id": "source", "filename": "source.txt", "mimeType": "text/plain"}, 1); err != nil {
				t.Fatal(err)
			}
			if linked {
				if err := os.WriteFile(filepath.Join(base, "external.txt"), []byte("original"), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Remove(filepath.Join(directory, "source.txt")); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("../external.txt", filepath.Join(directory, "source.txt")); err != nil {
					t.Fatal(err)
				}
			}
			q := Record{"directory": directory}
			source, err := owner.OpenSource(t.Context(), q, "source")
			if err != nil {
				t.Fatal(err)
			}
			defer source.Close()
			if err := os.Rename(directory, filepath.Join(base, "held")); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "source.txt"), []byte("foreign"), 0600); err != nil {
				t.Fatal(err)
			}
			data, err := storage.ReadFile(source.Path())
			if err != nil || string(data) != "original" {
				t.Fatalf("Accepted source was redirected: %q %v", data, err)
			}
			if _, err := owner.OpenSource(t.Context(), q, "source"); !errors.Is(err, syscall.ESTALE) {
				t.Fatalf("Replacement source was admitted: %v", err)
			}
		})
	}
}

func TestCodecAdmissionKeepsTheOpenedOriginalSource(t *testing.T) {
	base, engine := t.TempDir(), NewEngine()
	directory := filepath.Join(base, "assets")
	if _, err := engine.Catalog(directory).Publish(strings.NewReader("original"), Record{"id": "clip", "filename": "clip.mp4", "mimeType": "video/mp4"}, 1); err != nil {
		t.Fatal(err)
	}
	probe := filepath.Join(base, "probe")
	if err := os.WriteFile(probe, []byte("#!/bin/sh\nfor input in \"$@\"; do :; done\n[ \"$(cat \"$input\")\" = original ] || exit 1\nprintf '%s' '{\"streams\":[{\"codec_type\":\"video\",\"width\":96,\"height\":64,\"duration\":1,\"avg_frame_rate\":\"24/1\"}]}'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	controls := make(chan process.Control, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	swapped := false
	p := &processor{ctx: ctx, store: engine, q: Record{"directory": directory, "ffprobe": probe}, controls: controls, emit: func(event process.Event) bool {
		if event.Type == "started" {
			if err := os.Rename(directory, filepath.Join(base, "held")); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "clip.mp4"), []byte("foreign"), 0600); err != nil {
				t.Fatal(err)
			}
			swapped = true
			controls <- process.Control{Type: "admit"}
		}
		return true
	}}
	defer p.closeSources()
	info, err := p.inspect("clip")
	if err != nil || !swapped || info.duration != 1 {
		t.Fatalf("Codec did not consume the accepted source: %+v %v", info, err)
	}
}

func TestDeletionUnlinksOnlyTheOpenedOriginalDirectory(t *testing.T) {
	restoreIO(t)
	base := t.TempDir()
	directory, held := filepath.Join(base, "assets"), filepath.Join(base, "held")
	c := NewCatalog(directory)
	if _, err := c.Publish(strings.NewReader("original"), Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	swapped := false
	removeFile = func(root *os.Root, name string) error {
		if name == "saved.txt" && !swapped {
			if err := os.Rename(directory, held); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"saved.txt", "saved.meta.json"} {
				if err := os.WriteFile(filepath.Join(directory, name), []byte("foreign"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			swapped = true
		}
		return storage.RemoveInRoot(root, name)
	}
	if _, err := c.Delete("saved"); !errors.Is(err, syscall.ESTALE) || !swapped {
		t.Fatalf("Directory replacement was accepted: %v", err)
	}
	for _, name := range []string{"saved.txt", "saved.meta.json"} {
		if data, err := os.ReadFile(filepath.Join(directory, name)); err != nil || string(data) != "foreign" {
			t.Fatalf("Replacement changed: %s %q %v", name, data, err)
		}
		if _, err := os.Stat(filepath.Join(held, name)); !os.IsNotExist(err) {
			t.Fatalf("Original deletion unfinished: %s %v", name, err)
		}
	}
	if err := os.RemoveAll(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	if rows, err := c.List(2); err != nil || len(rows) != 0 {
		t.Fatalf("Restored source did not recover: %v %v", rows, err)
	}
}

func TestMetadataReadDoesNotCacheAReplacementTree(t *testing.T) {
	restoreIO(t)
	base := t.TempDir()
	directory, held := filepath.Join(base, "assets"), filepath.Join(base, "held")
	c := NewCatalog(directory)
	mustCreate(t, c, fixtureRecord("saved"))
	swapped := false
	readRecord = func(root *os.Root, name, id string) (Record, error) {
		if !swapped {
			if err := os.Rename(directory, held); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			foreign := fixtureRecord("saved")
			foreign["description"] = "foreign"
			data, _ := encode(foreign)
			if err := os.WriteFile(filepath.Join(directory, name), data, 0600); err != nil {
				t.Fatal(err)
			}
			swapped = true
		}
		return readRecordInRoot(root, name, id)
	}
	if _, err := c.Get("saved"); !errors.Is(err, syscall.ESTALE) || !swapped {
		t.Fatalf("Replacement read accepted: %v", err)
	}
	if err := os.RemoveAll(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	row, err := c.Get("saved")
	if err != nil || row["description"] != "Seated" {
		t.Fatalf("Original metadata did not recover: %v %v", row, err)
	}
}

func TestIntentCompletionKeepsReplacementReceiptsUntouched(t *testing.T) {
	restoreIO(t)
	base, engine := t.TempDir(), NewEngine()
	directory := filepath.Join(base, "assets")
	intents := filepath.Join(directory, ".deletions")
	if err := os.MkdirAll(intents, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(intents, "saved.json"), []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	held := filepath.Join(base, "held")
	swapped := false
	removeFile = func(root *os.Root, name string) error {
		if !swapped {
			if err := os.Rename(intents, held); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(intents, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(intents, name), []byte("foreign"), 0600); err != nil {
				t.Fatal(err)
			}
			swapped = true
		}
		return storage.RemoveInRoot(root, name)
	}
	q := Record{"op": "complete-delete", "directory": directory, "id": "saved"}
	if _, err := engine.Run(q); !errors.Is(err, syscall.ESTALE) || !swapped {
		t.Fatalf("Replacement receipt was accepted: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(intents, "saved.json")); err != nil || string(data) != "foreign" {
		t.Fatalf("Foreign receipt changed: %q %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(held, "saved.json")); !os.IsNotExist(err) {
		t.Fatalf("Original receipt was not removed: %v", err)
	}
	if err := os.RemoveAll(intents); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, intents); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.Run(q); err != nil {
		t.Fatal("Original completion did not settle", err)
	}
}
