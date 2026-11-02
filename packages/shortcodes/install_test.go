package shortcodes

import (
	"os"
	"path/filepath"
	"testing"
)

func TestInstallPreservesRawBytesEditsAndDeletion(t *testing.T) {
	for _, group := range []struct {
		kind, marker string
		names        []string
	}{
		{"follow-up", ".follow-up-installed", []string{"follow-up"}},
		{"inner", ".inner-voice-installed", []string{"inner-thought", "bring-forward", "terminate-session"}},
	} {
		t.Run(group.kind, func(t *testing.T) {
			directory, bundled := filepath.Join(t.TempDir(), "recipes"), t.TempDir()
			original := []byte("{\n  \"operator\": \"raw bundle\"\n}\n")
			for _, name := range group.names {
				if err := os.WriteFile(filepath.Join(bundled, name+".json"), original, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := Install(directory, bundled, group.kind); err != nil {
				t.Fatal(err)
			}
			for _, name := range group.names {
				path := filepath.Join(directory, name+".json")
				got, err := os.ReadFile(path)
				if err != nil || string(got) != string(original) {
					t.Fatalf("raw copy: %s %v", got, err)
				}
				if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
					t.Fatalf("private recipe: %v %v", info, err)
				}
				if err := os.WriteFile(path, []byte("custom invalid draft"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := Install(directory, bundled, group.kind); err != nil {
				t.Fatal(err)
			}
			for _, name := range group.names {
				path := filepath.Join(directory, name+".json")
				if got, err := os.ReadFile(path); err != nil || string(got) != "custom invalid draft" {
					t.Fatalf("edit overwritten: %s %v", got, err)
				}
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
			if err := Install(directory, bundled, group.kind); err != nil {
				t.Fatal(err)
			}
			for _, name := range group.names {
				if _, err := os.Stat(filepath.Join(directory, name+".json")); !os.IsNotExist(err) {
					t.Fatalf("deletion restored: %v", err)
				}
			}
			if marker, err := os.ReadFile(filepath.Join(directory, group.marker)); err != nil || string(marker) != "1\n" {
				t.Fatalf("marker: %s %v", marker, err)
			}
		})
	}
}
