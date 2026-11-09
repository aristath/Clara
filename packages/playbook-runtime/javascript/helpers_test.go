package javascript

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// These results were captured by executing the actual bundled helpers with
// Node 24.22.2 at the recorded predecessor, using only disposable files.
func TestActualHelpersMatchCapturedNodeResults(t *testing.T) {
	data, err := os.ReadFile("testdata/helpers-node.json")
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Predecessor   string            `json:"predecessor"`
		Node          string            `json:"node"`
		CustomSources map[string]string `json:"custom_sources"`
		Cases         []struct {
			Name         string            `json:"name"`
			Helper       string            `json:"helper"`
			SourceSHA256 string            `json:"source_sha256"`
			StdoutSHA256 string            `json:"stdout_sha256"`
			Env          map[string]string `json:"env"`
			Files        map[string]string `json:"files"`
			Written      map[string]string `json:"written"`
		} `json:"cases"`
	}
	if err = json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if wire.Predecessor != "0f30d6c1c16c2bb7eb8f4d83d64691bff7548547" || wire.Node != "v24.22.2" || len(wire.Cases) != 19 {
		t.Fatal("unexpected fixture provenance")
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	// Runtime source is intentionally retired by M4.3. Keep the original fixture
	// scripts and sibling bytes independent from the replacement implementation.
	sources, err := os.ReadFile("testdata/helpers-node-sources.json")
	if err != nil {
		t.Fatal(err)
	}
	var frozen struct {
		Files map[string]string `json:"files"`
	}
	if err := json.Unmarshal(sources, &frozen); err != nil {
		t.Fatal(err)
	}
	definitions := t.TempDir()
	for name, source := range frozen.Files {
		path := filepath.Join(definitions, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, test := range wire.Cases {
		t.Run(test.Name, func(t *testing.T) {
			filename := filepath.Join(definitions, test.Helper)
			if source, ok := wire.CustomSources[test.SourceSHA256]; ok {
				filename = filepath.Join(t.TempDir(), "files.mjs")
				if err := os.WriteFile(filename, []byte(source), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			source, err := os.ReadFile(filename)
			if err != nil {
				t.Fatal(err)
			}
			if digest(source) != test.SourceSHA256 {
				t.Fatal("helper source differs from captured predecessor")
			}
			work := t.TempDir()
			for name, text := range test.Files {
				path := filepath.Join(work, name)
				if err = os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(path, []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			env := map[string]string{}
			for key, value := range test.Env {
				env[key] = strings.ReplaceAll(strings.ReplaceAll(value, "__WORK__", work), "__APP__", app)
			}
			var stdout, stderr strings.Builder
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			err = Run(ctx, Options{Filename: filename, CWD: work, Env: env, Module: true, Output: func(stream, text string) {
				if stream == "stderr" {
					stderr.WriteString(text)
				} else {
					stdout.WriteString(text)
				}
			}})
			if err != nil {
				t.Fatalf("%v; stderr: %s", err, stderr.String())
			}
			if got := digest([]byte(stdout.String())); got != test.StdoutSHA256 {
				t.Fatalf("stdout hash %s, want %s; %s", got, test.StdoutSHA256, stdout.String())
			}
			files := map[string]string{}
			err = filepath.WalkDir(work, func(path string, entry fs.DirEntry, err error) error {
				if err != nil {
					return err
				}
				if entry.IsDir() {
					return nil
				}
				data, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				name, _ := filepath.Rel(work, path)
				files[name] = digest(data)
				return nil
			})
			if err != nil || !reflect.DeepEqual(files, test.Written) {
				t.Fatalf("files %v; want %v; error %v", files, test.Written, err)
			}
		})
	}
}

func digest(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }
