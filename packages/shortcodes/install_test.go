package shortcodes

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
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
			if err := Install(directory, bundled, group.kind, ""); err != nil {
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
			if err := Install(directory, bundled, group.kind, ""); err != nil {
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
			if err := Install(directory, bundled, group.kind, ""); err != nil {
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

func TestSoundInstallationAndDuration(t *testing.T) {
	bundled, err := filepath.Abs("../../data/shortcodes")
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	if err = Install(directory, bundled, "sounds", "duration guidance"); err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile(filepath.Join(bundled, "sfx.json"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "sfx.json")
	got, err := os.ReadFile(path)
	if err != nil || string(got) != string(source) {
		t.Fatalf("bundle bytes: %v", err)
	}
	current, err := (Store{directory}).Read("sfx")
	if err != nil {
		t.Fatal(err)
	}
	legacy := object(current.Get("recipe"))
	// Roundtrip through JSON to get a distinct recipe with ordered fields.
	raw, err := j.Decode(j.Encode(legacy))
	if err != nil {
		t.Fatal(err)
	}
	legacy = object(raw)
	props, args := j.New(), j.New()
	for _, key := range object(legacy.Get("props")).Keys() {
		if key != "duration" {
			props.Set(key, object(legacy.Get("props")).Get(key))
		}
	}
	for _, key := range object(legacy.Get("tool_call_args")).Keys() {
		if key != "duration" {
			args.Set(key, object(legacy.Get("tool_call_args")).Get(key))
		}
	}
	legacy.Set("props", props)
	legacy.Set("tool_call_args", args)
	legacy.Set("enabled", false)
	legacy.Set("usage", "custom instructions")
	before := string(j.Encode(legacy))
	if err = os.WriteFile(path, []byte(before), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(filepath.Join(directory, ".sfx-duration-installed")); err != nil {
		t.Fatal(err)
	}
	if err = Install(directory, bundled, "sounds", "duration guidance"); err != nil {
		t.Fatal(err)
	}
	after, err := (Store{directory}).Read("sfx")
	if err != nil {
		t.Fatal(err)
	}
	recipe := object(after.Get("recipe"))
	if recipe.Get("enabled") != false || recipe.Get("usage") != "custom instructions\nduration guidance" || !object(recipe.Get("props")).Has("duration") || object(recipe.Get("tool_call_args")).Get("duration") != "$props.duration" {
		t.Fatalf("upgrade: %s", j.Encode(recipe))
	}
	history, err := os.ReadFile(filepath.Join(directory, ".history", "sfx", records.Digest(before)+".json"))
	if err != nil || string(history) != before {
		t.Fatalf("history bytes: %s %v", history, err)
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = Install(directory, bundled, "sounds", "duration guidance"); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("deletion restored: %v", err)
	}
}
