package media

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestObservedPublicationWaitsForMissingMetadataAndBytes(t *testing.T) {
	for _, lost := range []string{"metadata", "bytes"} {
		for _, replace := range []bool{false, true} {
			t.Run(lost+map[bool]string{false: "/same-owner", true: "/replacement"}[replace], func(t *testing.T) {
				o, directory := NewOwner(), t.TempDir()
				row, err := o.Publish(directory, strings.NewReader("saved"), Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1000)
				if err != nil {
					t.Fatal(err)
				}
				directories, records := o.Checkpoint(), o.RecordObservations()
				path := filepath.Join(directory, text(row["storageKey"]))
				if lost == "metadata" {
					path = filepath.Join(directory, "saved.meta.json")
				}
				if err := os.Rename(path, path+"-held"); err != nil {
					t.Fatal(err)
				}
				if replace {
					o = NewOwner()
					o.Observe(directories)
					o.ObserveRecords(records)
				}
				q := Record{"op": "publication-record", "directory": directory, "id": "saved"}
				for range 2 {
					if _, err := o.Run(q); !errors.Is(err, ErrRecordUnavailable) {
						t.Fatal("Known publication became absent", err)
					}
				}
				if lost == "metadata" {
					// Library reads continue isolating broken records; they cannot
					// erase the retained operation's positive source observation.
					if row, err := o.Run(Record{"op": "get", "directory": directory, "id": "saved"}); err != nil || row.(Record) != nil {
						t.Fatal(row, err)
					}
					if _, err := o.Run(q); !errors.Is(err, ErrRecordUnavailable) {
						t.Fatal(err)
					}
				}
				if err := os.Rename(path+"-held", path); err != nil {
					t.Fatal(err)
				}
				if row, err := o.Run(q); err != nil || text(row.(Record)["id"]) != "saved" {
					t.Fatal("Publication did not recover", row, err)
				}
			})
		}
	}
}

func TestDeletedPublicationObservationDoesNotPreventExplicitRegeneration(t *testing.T) {
	o, directory := NewOwner(), t.TempDir()
	options := Record{"id": "derived", "filename": "derived.txt", "mimeType": "text/plain"}
	if _, err := o.Publish(directory, strings.NewReader("first"), options, 1000); err != nil {
		t.Fatal(err)
	}
	// Exercise the same catalogue deletion used by the canonical deletion owner.
	if _, err := o.engine.Catalog(directory).Delete("derived"); err != nil {
		t.Fatal(err)
	}
	replacement := NewOwner()
	replacement.Observe(o.Checkpoint())
	replacement.ObserveRecords(o.RecordObservations())
	q := Record{"op": "publication-record", "directory": directory, "id": "derived"}
	for range 2 {
		if _, err := replacement.Run(q); !errors.Is(err, ErrPublicationDeleted) {
			t.Fatal("Lost import could revive a retired identity", err)
		}
	}
	// A fresh explicit codec operation may reuse its deterministic derivative ID.
	if _, err := replacement.Publish(directory, strings.NewReader("second"), options, 2000); err != nil {
		t.Fatal("Explicit regeneration was blocked", err)
	}
	if row, err := replacement.Run(q); err != nil || text(row.(Record)["id"]) != "derived" {
		t.Fatal("New publication kept the retired observation", row, err)
	}
	// An older checkpoint must not replace current positive observations.
	replacement.ObserveRecords(o.RecordObservations())
	if _, err := replacement.Run(q); err != nil {
		t.Fatal(err)
	}
}
