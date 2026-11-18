package media

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
)

func TestBackendAcknowledgementUsesTheExistingIntentAndRecoversItsFinalFlush(t *testing.T) {
	restoreIO(t)
	directory := filepath.Join(t.TempDir(), "assets")
	intents := filepath.Join(directory, ".deletions")
	if err := os.MkdirAll(intents, 0700); err != nil {
		t.Fatal(err)
	}
	d := &Deletion{Version: 1, ID: "asset", Assets: []string{"asset"}, Backends: []Backend{{"image", "accepted"}, {"video", "remaining"}}}
	data, _ := encode(d)
	if err := os.WriteFile(filepath.Join(intents, "asset.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	failed := false
	syncFile = func(file *os.File) error {
		if filepath.Clean(file.Name()) == intents && !failed {
			failed = true
			return syscall.EIO
		}
		return file.Sync()
	}
	q := Record{"op": "ack-delete-backend", "directory": directory, "id": "asset", "backend": Record{"kind": "image", "id": "accepted"}}
	if _, err := NewEngine().Run(q); !errors.Is(err, syscall.EIO) {
		t.Fatalf("Expected lost final acknowledgement: %v", err)
	}
	persisted, err := readDeletion(NewCatalog(intents), "asset")
	if err != nil || len(persisted.Backends) != 1 || persisted.Backends[0].ID != "remaining" {
		t.Fatalf("Accepted target was not retired canonically: %v %v", persisted, err)
	}
	if _, err := NewEngine().Run(q); err != nil {
		t.Fatal("Acknowledgement replay failed", err)
	}
	q["backend"] = Record{"kind": "video", "id": "remaining"}
	if _, err := NewEngine().Run(q); err != nil {
		t.Fatal(err)
	}
	persisted, err = readDeletion(NewCatalog(intents), "asset")
	if err != nil || len(persisted.Backends) != 0 {
		t.Fatalf("Remaining target did not settle: %v %v", persisted, err)
	}
}

func TestDeletionScanIsolatesDamagedIntents(t *testing.T) {
	users := t.TempDir()
	intents := filepath.Join(users, "owner", "assets", ".deletions")
	if err := os.MkdirAll(intents, 0700); err != nil {
		t.Fatal(err)
	}
	valid, _ := encode(&Deletion{Version: 1, ID: "good", Assets: []string{"good"}, Backends: []Backend{}})
	for name, data := range map[string][]byte{"good.json": valid, "broken.json": []byte("damaged")} {
		if err := os.WriteFile(filepath.Join(intents, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := NewEngine().scanDeletions(users)
	if err != nil || len(rows) != 2 {
		t.Fatalf("Healthy work disappeared: %v %v", rows, err)
	}
	good, damaged := 0, 0
	for _, row := range rows {
		if row["error"] != nil {
			damaged++
		} else if row["deletion"].(*Deletion).ID == "good" {
			good++
		}
	}
	if good != 1 || damaged != 1 {
		t.Fatal(rows)
	}
}

func TestDeletionInventoryReadsOnceBeforeCompletingTombstones(t *testing.T) {
	restoreIO(t)
	users := t.TempDir()
	owner := NewEngine().Catalog(filepath.Join(users, "owner", "assets"))
	for _, id := range []string{"a-deleted", "z-neighbor"} {
		mustCreate(t, owner, fixtureRecord(id))
	}
	engine := NewEngine()
	reads := map[string]int{}
	readRecord = func(root *os.Root, path, id string) (Record, error) {
		reads[id]++
		return readRecordInRoot(root, path, id)
	}
	for _, label := range []string{"cold", "warm"} {
		clear(reads)
		rows, err := engine.allRecords(users, 123)
		if err != nil || len(rows) != 2 || reads["a-deleted"] != 1 || reads["z-neighbor"] != 1 {
			t.Fatalf("%s inventory: %v, %v; reads %v", label, rows, err, reads)
		}
	}
	deleted := fixtureRecord("a-deleted")
	deleted["deleted"] = true
	if err := owner.save(deleted, false); err != nil {
		t.Fatal(err)
	}
	asset := filepath.Join(owner.Directory, "a-deleted.png")
	if err := os.WriteFile(asset, []byte("retained until inventory validation"), 0600); err != nil {
		t.Fatal(err)
	}
	neighbor, _ := owner.Path("z-neighbor")
	original, err := os.ReadFile(neighbor)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(neighbor, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.allRecords(users, 123); err == nil {
		t.Fatal("damaged inventory became an authoritative deletion snapshot")
	}
	metadata, _ := owner.Path("a-deleted")
	for _, path := range []string{asset, metadata} {
		if _, err := os.Stat(path); err != nil {
			t.Fatal("finished deletion before validating its neighbor", err)
		}
	}
	if err := os.WriteFile(neighbor, original, 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := engine.allRecords(users, 123)
	if err != nil || len(rows) != 1 || text(rows[0]["id"]) != "z-neighbor" {
		t.Fatal("inventory did not recover after repair", rows, err)
	}
	for _, path := range []string{asset, metadata} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("tombstone did not finish after repair", err)
		}
	}
	// The strict snapshot also updates the ordinary catalog without reparsing.
	readRecord = func(root *os.Root, path, id string) (Record, error) {
		return nil, fmt.Errorf("unexpected reread: %s", id)
	}
	if row, err := engine.Catalog(owner.Directory).Get("z-neighbor"); err != nil || row == nil {
		t.Fatal("strict snapshot lost the record signature", row, err)
	}
	if rows, err := engine.Catalog(owner.Directory).List(123); err != nil || len(rows) != 1 {
		t.Fatal("strict snapshot was not reconciled into the catalog", rows, err)
	}
}

func TestDeletionRetainsSharedDescendantsAndRechecksReferences(t *testing.T) {
	users := t.TempDir()
	engine := NewEngine()
	owner := engine.Catalog(filepath.Join(users, "owner", "assets"))
	other := engine.Catalog(filepath.Join(users, "other", "assets"))
	for id, children := range map[string][]any{
		"root": {"shared", "private"}, "shared": {"nested"}, "nested": {"shared"},
		"private": {"private-child"}, "private-child": {},
	} {
		r := fixtureRecord(id)
		r["ownedAssetIds"] = children
		mustCreate(t, owner, r)
	}
	external := fixtureRecord("external")
	external["futureField"] = Record{"reference": "shared"}
	mustCreate(t, other, external)
	q := Record{"directory": owner.Directory, "usersDirectory": users, "now": 123, "id": "root"}
	deletion, err := engine.beginDeletion(q)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(deletion.Assets, []string{"root", "private", "private-child"}) {
		t.Fatalf("shared descendants entered the deletion plan: %v", deletion.Assets)
	}
	// A new external reference between planning and cleanup must retain the
	// previously private child and its descendants, even before cache expiry.
	external["description"] = "private"
	data, _ := encode(external)
	path, _ := other.Path("external")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	q["deletion"] = deletion
	data, err = encode(q)
	if err != nil {
		t.Fatal(err)
	}
	if err = decode(data, &q); err != nil {
		t.Fatal(err)
	}
	if _, err = engine.finishDeletion(q); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"shared", "nested", "private", "private-child"} {
		if r, err := owner.Get(id); err != nil || r == nil {
			t.Fatalf("retained %s disappeared: %v", id, err)
		}
	}
	if r, err := owner.Get("root"); err != nil || r != nil {
		t.Fatalf("root was not deleted: %v %v", r, err)
	}
}

func TestDeletionInventoryReconcilesOtherProfilesBeforeCacheExpiry(t *testing.T) {
	users := t.TempDir()
	engine := NewEngine()
	owner := engine.Catalog(filepath.Join(users, "owner", "assets"))
	other := engine.Catalog(filepath.Join(users, "other", "assets"))
	mustCreate(t, owner, fixtureRecord("root"))
	mustCreate(t, other, fixtureRecord("seed"))
	if _, err := other.List(123); err != nil {
		t.Fatal(err)
	}
	path, _ := other.Path("new-owner")
	r := fixtureRecord("new-owner")
	r["provenance"] = Record{"tool": "generate_image", "backend_job_id": "shared-backend"}
	data, _ := encode(r)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := engine.allRecords(users, 123)
	if err != nil || len(rows) != 3 {
		t.Fatalf("new ownership missing: %v %v", rows, err)
	}
	r["description"] = "External edit"
	data, _ = encode(r)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	rows, err = engine.allRecords(users, 123)
	found := false
	for _, row := range rows {
		if text(row["id"]) == "new-owner" && text(row["description"]) == "External edit" {
			found = true
		}
	}
	if err != nil || !found {
		t.Fatalf("external edit missing: %v %v", rows, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	rows, err = engine.allRecords(users, 123)
	if err != nil || len(rows) != 2 {
		t.Fatalf("removed ownership retained: %v %v", rows, err)
	}
}
