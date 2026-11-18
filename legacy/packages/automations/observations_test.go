package automations

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestAutomationShutdownDoesNotReleaseAReplacementWriter(t *testing.T) {
	root := filepath.Join(t.TempDir(), "automations")
	original := NewEngine()
	t.Cleanup(func() { _ = original.Close() })
	seed(t, original, root)
	if err := os.Rename(root, root+"-original"); err != nil {
		t.Fatal(err)
	}
	replacement := NewEngine()
	t.Cleanup(func() { _ = replacement.Close() })
	request(t, replacement, root, "filesEnsure")
	writer := filepath.Join(root, "writer.json")
	before, err := os.ReadFile(writer)
	if err != nil {
		t.Fatal(err)
	}
	if err := original.Close(); err == nil {
		t.Fatal("Released a writer in replacement storage")
	}
	after, err := os.ReadFile(writer)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("Replacement ownership was changed: %q %v", after, err)
	}
	if err := replacement.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root+"-original", root); err != nil {
		t.Fatal(err)
	}
	if err := original.Close(); err != nil {
		t.Fatal("Original writer did not release after restoration", err)
	}
}

func TestObservedAutomationStoreCannotBeReplacedOrLoseKnownRecords(t *testing.T) {
	for _, part := range []string{"root", "collection", "record"} {
		t.Run(part, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "automations")
			original := NewEngine()
			seed(t, original, root)
			guards, known := original.Checkpoint(), original.KnownRecords()
			if err := original.Close(); err != nil {
				t.Fatal(err)
			}
			path := root
			switch part {
			case "collection":
				path = filepath.Join(root, "rules")
			case "record":
				path = filepath.Join(root, relativeRecord("rules", testRuleID))
			}
			backup := path + "-original"
			if err := os.Rename(path, backup); err != nil {
				t.Fatal(err)
			}
			if part == "root" {
				// A valid, initialized empty replacement is also unavailable.
				other := NewEngine()
				request(t, other, root, "filesEnsure")
				if err := other.Close(); err != nil {
					t.Fatal(err)
				}
			} else if part == "collection" {
				if err := os.Mkdir(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			replacement := NewEngine()
			t.Cleanup(func() { _ = replacement.Close() })
			replacement.Observe(guards)
			replacement.ObserveRecords(known)
			if value, err := replacement.Run(newObject("directory", root, "op", "ruleList")); err == nil {
				t.Fatalf("Lost %s became an authoritative snapshot: %v", part, value)
			}
			if value, err := replacement.Run(newObject("directory", root, "op", "ruleGet", "id", testRuleID)); err == nil {
				t.Fatalf("Lost %s became a missing record: %v", part, value)
			}
			// Other profiles continue using their own stores.
			otherRoot := filepath.Join(t.TempDir(), "healthy")
			seed(t, replacement, otherRoot)
			if err := replacement.Close(); err != nil {
				t.Fatal(err)
			}
			if part != "record" {
				if err := os.RemoveAll(path); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Rename(backup, path); err != nil {
				t.Fatal(err)
			}
			// The same retained observations accept the restored original source.
			recovered := NewEngine()
			t.Cleanup(func() { _ = recovered.Close() })
			recovered.Observe(guards)
			recovered.ObserveRecords(known)
			rows := arr(request(t, recovered, root, "ruleList"))
			if len(rows) != 1 || obj(rows[0]).Get("id") != testRuleID {
				t.Fatalf("Restored rule was lost: %v", rows)
			}
		})
	}
}
