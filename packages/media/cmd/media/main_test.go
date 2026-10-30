package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func uploadInput(t *testing.T, directory string, chunks [][]byte, commit bool) *bytes.Buffer {
	t.Helper()
	q := map[string]any{"directory": directory, "now": 123, "options": map[string]any{"id": "upload", "filename": "clip.mp4", "mimeType": "video/mp4", "stream": true}}
	header, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	b := bytes.NewBuffer(append(header, '\n'))
	for _, p := range chunks {
		binary.Write(b, binary.BigEndian, uint32(len(p)))
		b.Write(p)
	}
	if commit {
		binary.Write(b, binary.BigEndian, uint32(0))
	}
	return b
}
func TestStreamingPublication(t *testing.T) {
	for _, commit := range []bool{true, false} {
		t.Run(map[bool]string{true: "complete", false: "interrupted"}[commit], func(t *testing.T) {
			dir := t.TempDir()
			input := uploadInput(t, dir, [][]byte{[]byte("first"), bytes.Repeat([]byte("more"), 100000)}, commit)
			var output bytes.Buffer
			if err := run(input, &output, true); err != nil {
				t.Fatal(err)
			}
			decoder := json.NewDecoder(&output)
			var ready map[string]any
			if err := decoder.Decode(&ready); err != nil || ready["ready"] != true {
				t.Fatalf("missing readiness: %v %v", ready, err)
			}
			var response map[string]any
			if err := decoder.Decode(&response); err != nil {
				t.Fatal(err)
			}
			entries, _ := os.ReadDir(dir)
			if !commit {
				if response["error"] == nil || len(entries) != 0 {
					t.Fatalf("partial publication: %s %v", output.String(), entries)
				}
				return
			}
			r := response["value"].(map[string]any)
			if r["sizeBytes"] != float64(400005) {
				t.Fatal(r)
			}
			data, err := os.ReadFile(filepath.Join(dir, "upload.mp4"))
			if err != nil || len(data) != 400005 {
				t.Fatal(len(data), err)
			}
			if _, err := os.Stat(filepath.Join(dir, "upload.meta.json")); err != nil {
				t.Fatal(err)
			}
		})
	}
}
func TestTruncatedChunkCannotPublish(t *testing.T) {
	dir := t.TempDir()
	input := uploadInput(t, dir, nil, false)
	binary.Write(input, binary.BigEndian, uint32(100))
	input.WriteString("partial")
	var output bytes.Buffer
	if err := run(input, &output, true); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 0 || !bytes.Contains(output.Bytes(), []byte("unexpected EOF")) {
		t.Fatal(entries, output.String())
	}
}
func TestRequestsAreDelimitedOnlyByLF(t *testing.T) {
	input := bytes.NewBufferString("{\"op\":\"safe-name\",\"value\":\"α\u2028β\u2029🌿\"}\n{\"op\":\"safe-name\",\"value\":\"../private\"}\n")
	var output bytes.Buffer
	if err := run(input, &output, false); err != nil {
		t.Fatal(err)
	}
	if output.String() != "{\"value\":true}\n{\"value\":false}\n" {
		t.Fatal(output.String())
	}
}
