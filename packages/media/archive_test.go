package media

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	storage "github.com/aristath/go-storage"
)

func archiveFixture(t *testing.T) (*Owner, string) {
	t.Helper()
	directory := t.TempDir()
	for name, data := range map[string]string{"calm.wav": "audio", "calm.json": `{"displayName":"Calm","description":"generator prompt","cyclesRequested":3,"createdAt":"2026-11-01T12:00:00Z","jobId":"job-1"}`} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return NewOwner(), directory
}
func archiveRun(t *testing.T, owner *Owner, directory, op string, fields Record) any {
	t.Helper()
	q := Record{"directory": directory, "op": op, "filename": "calm.wav"}
	for key, value := range fields {
		q[key] = value
	}
	value, err := owner.Run(q)
	if err != nil {
		t.Fatal(op, err)
	}
	return value
}
func archivePlan(t *testing.T, value any) Record {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var plan Record
	if err := json.Unmarshal(data, &plan); err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestArchiveInventoryKeepsIncompleteMediaAndIgnoresSymlinks(t *testing.T) {
	owner, directory := archiveFixture(t)
	for name, data := range map[string]string{"broken.wav": "still manageable", "broken.json": "{broken", "calm.wav.label.json": `{"description":"User label","people":["John"],"tags":["rest"],"displayName":"Evening"}`} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(directory, "calm.wav"), filepath.Join(directory, "link.wav")); err != nil {
		t.Fatal(err)
	}
	rows := archiveRun(t, owner, directory, "archive-list", nil).([]any)
	if len(rows) != 2 {
		t.Fatal(rows)
	}
	calm := object(rows[1])
	broken := object(rows[0])
	if calm["displayName"] != "Evening" || calm["description"] != "User label" || object(calm["provenance"])["prompt"] != "generator prompt" {
		t.Fatal(calm)
	}
	if broken["filename"] != "broken.wav" || broken["provenance"] != nil || broken["description"] != "" {
		t.Fatal(broken)
	}
	if value := archiveRun(t, owner, directory, "archive-get", Record{"filename": "missing.wav"}); value != nil {
		t.Fatal("missing archive returned a typed record", value)
	}
	if _, err := owner.Run(Record{"directory": directory, "op": "archive-get", "filename": "../calm.wav"}); err == nil {
		t.Fatal("path traversal accepted")
	}
}

func TestArchiveLabelPublicationRepairsOriginalBytesAfterOwnerReplacement(t *testing.T) {
	restoreIO(t)
	owner, directory := archiveFixture(t)
	original, err := os.ReadFile(filepath.Join(directory, "calm.json"))
	if err != nil {
		t.Fatal(err)
	}
	plan := archivePlan(t, archiveRun(t, owner, directory, "archive-prepare-update", Record{"value": Record{"filename": "Night", "description": "Saved label", "tags": []any{"quiet"}}}))
	checkpoint := owner.Checkpoint()
	syncFile = failDirectorySync
	_, err = owner.Run(Record{"directory": directory, "op": "archive-publish-update", "plan": plan})
	var published *PublishedError
	if !errors.As(err, &published) {
		t.Fatal("published output was not retained", err)
	}
	applied, err := os.ReadFile(filepath.Join(directory, "calm.wav.label.json"))
	if err != nil {
		t.Fatal(err)
	}
	owner = NewOwner()
	owner.Observe(checkpoint)
	_, err = owner.Run(Record{"directory": directory, "op": "archive-publish-update", "plan": plan})
	if !errors.As(err, &published) {
		t.Fatal("confirmation failure forgot applied status", err)
	}
	syncFile = (*os.File).Sync
	archiveRun(t, owner, directory, "archive-publish-update", Record{"plan": plan})
	confirmed, err := os.ReadFile(filepath.Join(directory, "calm.wav.label.json"))
	if err != nil || string(confirmed) != string(applied) {
		t.Fatal("repair changed prepared label", err)
	}
	generator, err := os.ReadFile(filepath.Join(directory, "calm.json"))
	if err != nil || string(generator) != string(original) {
		t.Fatal("label edit changed generator metadata", err)
	}
	row := archiveRun(t, owner, directory, "archive-get", nil).(Record)
	if row["displayName"] != "Night" || row["description"] != "Saved label" {
		t.Fatal(row)
	}
	if err := os.WriteFile(filepath.Join(directory, "calm.wav.label.json"), []byte(`{"description":"newer edit"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := owner.Run(Record{"directory": directory, "op": "archive-publish-update", "plan": plan}); !errors.Is(err, ErrMetadataChanged) {
		t.Fatal("newer edit overwritten", err)
	}
}

func TestArchivePartialDeletionResumesSidecarsWithoutRemovingReplacement(t *testing.T) {
	for _, replacement := range []bool{false, true} {
		t.Run(map[bool]string{false: "resume", true: "replacement"}[replacement], func(t *testing.T) {
			restoreIO(t)
			t.Cleanup(func() { unlinkArchivedFile = storage.UnlinkInRoot })
			owner, directory := archiveFixture(t)
			if err := os.WriteFile(filepath.Join(directory, "calm.wav.label.json"), []byte(`{"tags":["quiet"]}`), 0600); err != nil {
				t.Fatal(err)
			}
			plan := archivePlan(t, archiveRun(t, owner, directory, "archive-prepare-delete", nil))
			checkpoint := owner.Checkpoint()
			unlinkArchivedFile = func(root *os.Root, name string) error {
				if name == "calm.json" {
					return errors.New("sidecar busy")
				}
				return storage.UnlinkInRoot(root, name)
			}
			if _, err := owner.Run(Record{"directory": directory, "op": "archive-delete", "plan": plan}); err == nil {
				t.Fatal("incomplete deletion reported success")
			}
			if _, err := os.Stat(filepath.Join(directory, "calm.wav")); !os.IsNotExist(err) {
				t.Fatal("primary file was not removed", err)
			}
			owner = NewOwner()
			owner.Observe(checkpoint)
			unlinkArchivedFile = storage.UnlinkInRoot
			if replacement {
				if err := os.WriteFile(filepath.Join(directory, "calm.wav"), []byte("new recording"), 0600); err != nil {
					t.Fatal(err)
				}
				if _, err := owner.Run(Record{"directory": directory, "op": "archive-delete", "plan": plan}); !errors.Is(err, ErrMetadataChanged) {
					t.Fatal("replacement deletion accepted", err)
				}
				for _, name := range archiveNames("calm.wav") {
					if _, err := os.Stat(filepath.Join(directory, name)); err != nil {
						t.Fatal("replacement or sidecar removed", name, err)
					}
				}
			} else {
				archiveRun(t, owner, directory, "archive-delete", Record{"plan": plan})
				archiveRun(t, owner, directory, "archive-delete", Record{"plan": plan})
				entries, err := os.ReadDir(directory)
				if err != nil || len(entries) != 0 {
					t.Fatal("sidecar cleanup lost", entries, err)
				}
			}
		})
	}
}

func TestArchiveDirectoryOutageIsNotEmptyAfterOwnerReplacement(t *testing.T) {
	owner, directory := archiveFixture(t)
	archiveRun(t, owner, directory, "archive-list", nil)
	checkpoint := owner.Checkpoint()
	if err := os.Rename(directory, directory+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(directory+"-held", directory) })
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	owner = NewOwner()
	owner.Observe(checkpoint)
	if _, err := owner.Run(Record{"directory": directory, "op": "archive-list"}); err == nil {
		t.Fatal("replacement directory treated as empty inventory")
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory+"-held", directory); err != nil {
		t.Fatal(err)
	}
	if len(archiveRun(t, owner, directory, "archive-list", nil).([]any)) != 1 {
		t.Fatal("original archive did not recover")
	}
}

func TestArchiveDeletionUnlinksDamagedMetadataSymlinkWithoutTouchingTarget(t *testing.T) {
	owner, directory := archiveFixture(t)
	target := filepath.Join(t.TempDir(), "outside.json")
	if err := os.WriteFile(target, []byte(`{"description":"outside"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(directory, "calm.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(directory, "calm.json")); err != nil {
		t.Fatal(err)
	}
	plan := archivePlan(t, archiveRun(t, owner, directory, "archive-prepare-delete", nil))
	archiveRun(t, owner, directory, "archive-delete", Record{"plan": plan})
	if data, err := os.ReadFile(target); err != nil || string(data) != `{"description":"outside"}` {
		t.Fatal("archive deletion touched linked metadata", err)
	}
}

func TestArchiveLabelEditRepairsSpecialMetadataWithoutReadingItsTarget(t *testing.T) {
	for _, kind := range []string{"symlink", "fifo"} {
		t.Run(kind, func(t *testing.T) {
			owner, directory := archiveFixture(t)
			label := filepath.Join(directory, "calm.wav.label.json")
			target := filepath.Join(t.TempDir(), "preserve.json")
			if err := os.WriteFile(target, []byte(`{"description":"outside"}`), 0600); err != nil {
				t.Fatal(err)
			}
			if kind == "symlink" {
				if err := os.Symlink(target, label); err != nil {
					t.Fatal(err)
				}
			} else if err := syscall.Mkfifo(label, 0600); err != nil {
				t.Fatal(err)
			}
			plan := archivePlan(t, archiveRun(t, owner, directory, "archive-prepare-update", Record{"value": Record{"description": "Repaired"}}))
			archiveRun(t, owner, directory, "archive-publish-update", Record{"plan": plan})
			row := archiveRun(t, owner, directory, "archive-get", nil).(Record)
			if row["description"] != "Repaired" {
				t.Fatal(row)
			}
			if data, err := os.ReadFile(target); err != nil || string(data) != `{"description":"outside"}` {
				t.Fatal("label edit followed damaged metadata", err)
			}
		})
	}
}

func TestArchiveStreamPinsAuthorizedBytesAndRejectsReplacementLinks(t *testing.T) {
	owner, directory := archiveFixture(t)
	archiveRun(t, owner, directory, "archive-get", nil)
	file, err := owner.OpenArchive(directory, "calm.wav")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := os.Rename(directory, directory+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(directory+"-held", directory) })
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := owner.OpenArchive(directory, "calm.wav"); err == nil {
		t.Fatal("replacement directory admitted a new stream")
	}
	if data, err := io.ReadAll(file); err != nil || string(data) != "audio" {
		t.Fatal("admitted stream lost its original bytes", err)
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory+"-held", directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(directory, "calm.wav")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(directory, "calm.json"), filepath.Join(directory, "calm.wav")); err != nil {
		t.Fatal(err)
	}
	if file, err := owner.OpenArchive(directory, "calm.wav"); err == nil {
		file.Close()
		t.Fatal("archived stream followed a replacement link")
	}
}
