package helpers_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aristath/go-playbook-runtime/helpers"
	"github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if err := process.Child(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if handled, err := helpers.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if handled, err := javascript.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func spawn(ctx context.Context, command process.Command) (process.Output, error) {
	controls := make(chan process.Control, 1)
	return process.Run(ctx, command, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
}

func TestNativeHelpersMatchFrozenNodeResults(t *testing.T) {
	data, err := os.ReadFile("../javascript/testdata/helpers-node.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Predecessor, Node string
		CustomSources     map[string]string `json:"custom_sources"`
		Cases             []struct {
			Name, Helper        string
			SourceSHA256        string `json:"source_sha256"`
			StdoutSHA256        string `json:"stdout_sha256"`
			Env, Files, Written map[string]string
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.Predecessor != "0f30d6c1c16c2bb7eb8f4d83d64691bff7548547" || fixture.Node != "v24.22.2" || len(fixture.Cases) != 19 {
		t.Fatal("Changed predecessor provenance")
	}
	data, err = os.ReadFile("../javascript/testdata/helpers-node-sources.json")
	if err != nil {
		t.Fatal(err)
	}
	var frozen struct{ Files map[string]string }
	if err := json.Unmarshal(data, &frozen); err != nil {
		t.Fatal(err)
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	families := map[string]string{"generate-clara-image": "image", "generate-clara-video": "video", "generation-references": "references", "identity-seeds": "identity"}
	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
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
			source := frozen.Files[test.Helper]
			if custom, ok := fixture.CustomSources[test.SourceSHA256]; ok {
				source = custom
			}
			if hash([]byte(source)) != test.SourceSHA256 {
				t.Fatal("Frozen helper differs from actual captured source")
			}
			work := t.TempDir()
			for name, source := range test.Files {
				path := filepath.Join(work, name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(source), 0600); err != nil {
					t.Fatal(err)
				}
			}
			env := map[string]string{}
			for key, value := range test.Env {
				env[key] = strings.ReplaceAll(strings.ReplaceAll(value, "__WORK__", work), "__APP__", app)
			}
			family, _, _ := strings.Cut(test.Helper, "/")
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			output, err := helpers.Run(ctx, families[family], helpers.Options{DefinitionDir: filepath.Join(definitions, family), CWD: work, Env: env, Spawn: spawn})
			if err != nil {
				t.Fatal(err)
			}
			if got := hash([]byte(output)); got != test.StdoutSHA256 {
				t.Fatalf("stdout hash %s, want %s; %s", got, test.StdoutSHA256, output)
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
				files[name] = hash(data)
				return nil
			})
			if err != nil || !reflect.DeepEqual(files, test.Written) {
				t.Fatalf("files %v; want %v; error %v", files, test.Written, err)
			}
		})
	}
}

func hash(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }
