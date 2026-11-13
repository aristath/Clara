package media

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	storage "github.com/aristath/go-storage"
)

func fixtureRecord(id string) Record {
	return Record{"id": id, "storageKey": id + ".png", "filename": "Clara.png", "mimeType": "image/png", "sizeBytes": 3, "sha256": "hash", "width": nil, "height": nil, "source": "tool", "createdAt": 123, "description": "Seated", "people": []any{"Clara"}, "tags": []any{"identity-seed"}, "provenance": Record{"tool": "generate_image", "parameters": Record{"unknown": []any{nil, false, "text"}}}, "futureField": false}
}
func mustCreate(t *testing.T, c *Catalog, r Record) {
	t.Helper()
	if e := c.Create(r); e != nil {
		t.Fatal(e)
	}
}
func restoreIO(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		replaceFile = storage.RenameInRoot
		syncFile = (*os.File).Sync
		removeFile = storage.RemoveInRoot
		readRecord = readRecordInRoot
	})
}
func TestFailedReplacementRetainsOldRecord(t *testing.T) {
	restoreIO(t)
	c := NewCatalog(t.TempDir())
	mustCreate(t, c, fixtureRecord("image"))
	replaceFile = func(*os.Root, string, string) error { return errors.New("Replacement failed") }
	if _, err := c.Update("image", Record{"description": "Lost"}); err == nil {
		t.Fatal("replacement succeeded")
	}
	r, _ := c.Get("image")
	if text(r["description"]) != "Seated" {
		t.Fatal(r)
	}
	replaceFile = storage.RenameInRoot
	if _, err := c.Update("image", Record{"description": "Retried"}); err != nil {
		t.Fatal(err)
	}
	r, _ = NewCatalog(c.Directory).Get("image")
	if text(r["description"]) != "Retried" {
		t.Fatal(r)
	}
}
func failDirectorySync(f *os.File) error {
	info, e := f.Stat()
	if e == nil && info.IsDir() {
		return errors.New("Directory flush failed")
	}
	return f.Sync()
}
func TestPublishedMetadataSurvivesFinalFlushFailure(t *testing.T) {
	for _, create := range []bool{true, false} {
		t.Run(map[bool]string{true: "create", false: "update"}[create], func(t *testing.T) {
			restoreIO(t)
			c := NewCatalog(t.TempDir())
			if !create {
				mustCreate(t, c, fixtureRecord("image"))
			}
			syncFile = failDirectorySync
			var err error
			if create {
				err = c.Create(fixtureRecord("image"))
			} else {
				_, err = c.Update("image", Record{"description": "Applied"})
			}
			var published *PublishedError
			if !errors.As(err, &published) {
				t.Fatal(err)
			}
			r, e := NewCatalog(c.Directory).Get("image")
			if e != nil || r == nil {
				t.Fatalf("published record lost: %v", e)
			}
			if !create && text(r["description"]) != "Applied" {
				t.Fatal(r)
			}
		})
	}
}
func TestPublisherKeepsBytesAfterMetadataPublication(t *testing.T) {
	restoreIO(t)
	c := NewCatalog(t.TempDir())
	syncFile = failDirectorySync
	_, err := c.Publish(bytes.NewBufferString("png"), Record{"id": "image", "filename": "image.png", "mimeType": "image/png", "source": "tool"}, 123)
	var published *PublishedError
	if !errors.As(err, &published) {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(c.Directory, "image.png"))
	if err != nil || string(data) != "png" {
		t.Fatalf("published bytes removed: %v", err)
	}
	r, err := NewCatalog(c.Directory).Get("image")
	if err != nil || r == nil {
		t.Fatalf("published metadata removed: %v", err)
	}
}
func TestInterruptedDeletionFinishesAfterReopen(t *testing.T) {
	restoreIO(t)
	c := NewCatalog(t.TempDir())
	mustCreate(t, c, fixtureRecord("image"))
	path := filepath.Join(c.Directory, "image.png")
	os.WriteFile(path, []byte("png"), 0600)
	removeFile = func(root *os.Root, p string) error {
		if p == filepath.Base(path) {
			return errors.New("Temporarily busy")
		}
		return storage.RemoveInRoot(root, p)
	}
	if _, err := c.Delete("image"); err == nil {
		t.Fatal("deletion succeeded")
	}
	if r, _ := c.Get("image"); r != nil {
		t.Fatal("deleting record visible")
	}
	removeFile = storage.RemoveInRoot
	rows, err := NewCatalog(c.Directory).List(1)
	if err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	entries, err := os.ReadDir(c.Directory)
	if err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}
func TestUnchangedMetadataIsNotReparsed(t *testing.T) {
	restoreIO(t)
	c := NewCatalog(t.TempDir())
	mustCreate(t, c, fixtureRecord("image"))
	c.List(0)
	count := 0
	readRecord = func(root *os.Root, path, id string) (Record, error) { count++; return readRecordInRoot(root, path, id) }
	for i := 0; i < 20; i++ {
		c.Get("image")
		c.List(1001 + float64(i)*1001)
	}
	if count != 0 {
		t.Fatalf("reparsed unchanged metadata %d times", count)
	}
}
func TestPublicationRollbackAndExclusiveIDs(t *testing.T) {
	c := NewCatalog(t.TempDir())
	opts := Record{"id": "image", "filename": "image.png", "mimeType": "image/png", "source": "tool"}
	a, err := c.Publish(bytes.NewBufferString("original"), opts, 123)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"image.png", "image.meta.json"} {
		info, err := os.Stat(filepath.Join(c.Directory, name))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("publication did not create a private %s: %v %v", name, info, err)
		}
	}
	if _, err := c.Publish(bytes.NewBufferString("replacement"), opts, 124); err == nil {
		t.Fatal("overwrote ID")
	}
	b, err := c.Get("image")
	left, _ := encode(a)
	right, _ := encode(b)
	if err != nil || !bytes.Equal(left, right) {
		t.Fatalf("record changed: %v", err)
	}
	data, _ := os.ReadFile(filepath.Join(c.Directory, "image.png"))
	if string(data) != "original" {
		t.Fatal(string(data))
	}
}

func TestCreateRejectsUnsafeMetadataPaths(t *testing.T) {
	for _, field := range []string{"id", "storageKey"} {
		c := NewCatalog(t.TempDir())
		r := fixtureRecord("image")
		r[field] = "../private"
		if err := c.Create(r); err == nil {
			t.Fatalf("accepted unsafe %s", field)
		}
		files, err := os.ReadDir(c.Directory)
		if err != nil || len(files) != 0 {
			t.Fatalf("invalid metadata published files: %v %v", files, err)
		}
	}
}

func TestCallerObjectsCannotMutateCatalog(t *testing.T) {
	c := NewCatalog(t.TempDir())
	input := fixtureRecord("image")
	mustCreate(t, c, input)
	input["description"] = "Caller mutation"
	input["tags"].([]any)[0] = "caller-tag"
	got, _ := c.Get("image")
	if text(got["description"]) != "Seated" || text(list(got["tags"])[0]) != "identity-seed" {
		t.Fatal(got)
	}
	got["description"] = "Read mutation"
	object(got["provenance"])["tool"] = "changed"
	rows, _ := c.List(0)
	list(rows[0]["people"])[0] = "changed"
	got, _ = c.Get("image")
	if text(got["description"]) != "Seated" || text(object(got["provenance"])["tool"]) != "generate_image" || text(list(got["people"])[0]) != "Clara" {
		t.Fatal(got)
	}
}

func TestDamagedRecordIsIsolatedAndRepairIsVisible(t *testing.T) {
	c := NewCatalog(t.TempDir())
	path, _ := c.Path("damaged")
	private := []byte("damaged private prompt")
	if err := os.WriteFile(path, private, 0600); err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stderr = write
	defer func() { os.Stderr = old; read.Close(); write.Close() }()
	got, err := c.Get("damaged")
	write.Close()
	os.Stderr = old
	if err != nil || got != nil {
		t.Fatal(got, err)
	}
	warning, err := io.ReadAll(read)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(warning, []byte("damaged")) || bytes.Contains(warning, []byte("private prompt")) {
		t.Fatal(string(warning))
	}
	data, _ := os.ReadFile(path)
	if !bytes.Equal(data, private) {
		t.Fatal("damaged record was changed")
	}
	repaired, _ := encode(fixtureRecord("damaged"))
	os.WriteFile(path, repaired, 0600)
	got, err = c.Get("damaged")
	if err != nil || got == nil {
		t.Fatal(got, err)
	}
}

func TestExternalCatalogRefreshPreservesUnknownMetadataMissingBytesAndExplicitRepairs(t *testing.T) {
	directory := t.TempDir()
	c := NewCatalog(directory)
	seed := func(id, description string) {
		t.Helper()
		r := fixtureRecord(id)
		r["description"] = description
		data, err := encode(r)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(directory, id+".meta.json"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	seed("image", "Seated")
	row, err := c.Get("image")
	if err != nil || row["futureField"] != false || text(row["source"]) != "tool" {
		t.Fatal("record lost unknown fields", row, err)
	}
	c = NewCatalog(directory)
	if rows, err := c.List(0); err != nil || len(rows) != 1 {
		t.Fatal("reopen lost missing-byte metadata", rows, err)
	}
	seed("image", "External edit")
	seed("other", "Other")
	rows, err := c.List(1001)
	if err != nil || len(rows) != 2 || rows[0]["description"] != "External edit" {
		t.Fatal("external edit/create not refreshed", rows, err)
	}
	if err := os.Remove(filepath.Join(directory, "other.meta.json")); err != nil {
		t.Fatal(err)
	}
	rows, err = c.List(2002)
	if err != nil || len(rows) != 1 || rows[0]["id"] != "image" {
		t.Fatal("external removal not reflected", rows, err)
	}
	for _, item := range []Record{func() Record { r := fixtureRecord("bad-key"); r["storageKey"] = "../private.png"; return r }(), func() Record { r := fixtureRecord("bad-id"); r["id"] = "../outside"; return r }()} {
		id := "bad-key"
		if item["id"] == "../outside" {
			id = "bad-id"
		}
		data, err := encode(item)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, id+".meta.json"), data, 0600); err != nil {
			t.Fatal(err)
		}
		if got, err := c.Get(id); err != nil || got != nil {
			t.Fatal("unsafe external metadata accepted", id, got, err)
		}
	}
	external := filepath.Join(t.TempDir(), "outside.json")
	data, err := encode(fixtureRecord("linked"))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(external, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(external, filepath.Join(directory, "linked.meta.json")); err != nil {
		t.Fatal(err)
	}
	if got, err := c.Get("linked"); err != nil || got != nil {
		t.Fatal("symlinked metadata accepted", got, err)
	}
}
