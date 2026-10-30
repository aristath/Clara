package media

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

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
