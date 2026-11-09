package helpers_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aristath/go-playbook-runtime/helpers"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Preserves the custom render.mjs contract from image-workflow.test.ts at
// 67874fb5, through the real native JavaScript process entry point.
func TestCustomImagePipelineRendersOriginalPNGAndParameters(t *testing.T) {
	script := `import {writeFileSync} from 'node:fs';import {resolve} from 'node:path';writeFileSync('image.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=','base64'));console.log(JSON.stringify({path:resolve('image.png'),mimeType:'image/png',parameters:{implementation:'fixture'}}))`
	result, err := helpers.RenderImage(t.Context(), j.New("render", "render.mjs", "sources", j.New("render.mjs", script)), j.New("prompt", "Alternate"), helpers.Options{CWD: t.TempDir(), Spawn: spawn}, time.Minute)
	if err != nil || !j.DeepEqual(result.Get("parameters"), j.New("implementation", "fixture")) {
		t.Fatal(result, err)
	}
	data, err := os.ReadFile(result.Get("path").(string))
	if err != nil || !bytes.HasPrefix(data, []byte{137, 80, 78, 71, 13, 10, 26, 10}) {
		t.Fatal("Custom renderer PNG bytes changed", data, err)
	}
}

// The controlled script and expectations are from imagegen.test.ts at 67874fb5.
const imagePipelineScript = `import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const input=JSON.parse(readFileSync(process.env.IMAGE_REQUEST_FILE,'utf8'));
if(!existsSync('receipt.json')) {
 writeFileSync('output.bin',input.message);
 writeFileSync('receipt.json',JSON.stringify({path:resolve('output.bin'),mimeType:'image/png',parameters:{message:input.message}}));
 writeFileSync('submissions','1');
 if(input.interrupt) process.exit(3);
}
process.stdout.write(readFileSync('receipt.json','utf8'));`

func TestFrozenImagePipelineRecoversActualScriptReceiptWithoutAnotherSubmission(t *testing.T) {
	for _, interrupted := range []bool{false, true} {
		t.Run(map[bool]string{false: "ordinary", true: "lost-return"}[interrupted], func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			directory := t.TempDir()
			pipeline := j.New("render", "fixture.mjs", "sources", j.New("fixture.mjs", imagePipelineScript))
			settings := j.New("message", "retained α🐾", "interrupt", interrupted)
			options := helpers.Options{CWD: directory, Spawn: spawn}
			result, err := helpers.RenderImage(ctx, pipeline, settings, options, time.Minute)
			if interrupted {
				var unknown *helpers.ImageOutcomeUnknownError
				if !errors.As(err, &unknown) {
					t.Fatal("Lost script return must remain uncertain", result, err)
				}
				result, err = helpers.RenderImage(ctx, pipeline, settings, options, time.Minute)
			}
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(result.Get("path").(string))
			if err != nil || string(data) != "retained α🐾" {
				t.Fatal(string(data), err)
			}
			data, err = os.ReadFile(filepath.Join(directory, "submissions"))
			if err != nil || string(data) != "1" {
				t.Fatal("Accepted generation repeated", string(data), err)
			}
		})
	}
}

func TestImagePipelinePreservesDefiniteAndUncertainFailureReceipts(t *testing.T) {
	for _, tc := range []struct {
		name, receipt string
		code          int
		unknown       bool
	}{
		{"definite-rejection", `{"error":"Required weight is missing","outcomeUnknown":false}`, 1, false},
		{"null-failure", `null`, 1, true},
		{"array-failure", `[]`, 1, true},
		{"empty-failure", `{}`, 1, true},
		{"unreadable-success", `not json`, 0, true},
		{"missing-image", `{}`, 0, true},
		{"wrong-mime", `{"path":"output.bin","mimeType":"text/plain"}`, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pipeline := j.New("render", "render.py", "sources", j.New("render.py", "controlled"))
			_, err := helpers.RenderImage(context.Background(), pipeline, j.New(), helpers.Options{CWD: t.TempDir(), Spawn: func(context.Context, process.Command) (process.Output, error) {
				return process.Output{Stdout: []byte(tc.receipt), ExitCode: &tc.code}, nil
			}}, time.Minute)
			var unknown *helpers.ImageOutcomeUnknownError
			if err == nil || errors.As(err, &unknown) != tc.unknown {
				t.Fatal(err)
			}
			if !tc.unknown && err.Error() != "Required weight is missing" {
				t.Fatal(err)
			}
		})
	}
}

func TestImagePipelineDamagedSourcesCannotOverwriteRetainedFilesOrDispatch(t *testing.T) {
	directory := t.TempDir()
	keep := filepath.Join(directory, "keep.py")
	if err := os.WriteFile(keep, []byte("retained"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, sources := range []*j.Object{j.New("../foreign.py", "bad"), j.New("keep.py", "overwritten", "render.py", 7), j.New("keep.py", "overwritten")} {
		_, err := helpers.RenderImage(context.Background(), j.New("render", "render.py", "sources", sources), j.New(), helpers.Options{CWD: directory, Spawn: func(context.Context, process.Command) (process.Output, error) {
			t.Fatal("Invalid frozen source dispatched a provider")
			return process.Output{}, nil
		}}, time.Minute)
		if err == nil {
			t.Fatal("Invalid frozen source accepted")
		}
		data, err := os.ReadFile(keep)
		if err != nil || string(data) != "retained" {
			t.Fatal(string(data), err)
		}
	}
}

func TestImagePipelineResolvesRelativeReceiptAgainstFrozenDirectory(t *testing.T) {
	directory := t.TempDir()
	script := strings.Replace(imagePipelineScript, "path:resolve('output.bin')", "path:'output.bin'", 1)
	result, err := helpers.RenderImage(t.Context(), j.New("render", "fixture.mjs", "sources", j.New("fixture.mjs", script)), j.New("message", "relative"), helpers.Options{CWD: directory, Spawn: spawn}, time.Minute)
	if err != nil || result.Get("path") != filepath.Join(directory, "output.bin") || !j.DeepEqual(result.Get("parameters"), j.New("message", "relative")) {
		t.Fatal("Relative receipt lost its frozen script directory or custom parameters", result, err)
	}
	data, err := os.ReadFile(result.Get("path").(string))
	if err != nil || string(data) != "relative" {
		t.Fatal(string(data), err)
	}
}
