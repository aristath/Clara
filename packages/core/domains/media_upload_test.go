package domains

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeMediaUploadRequiresExplicitCompletion(t *testing.T) {
	for _, mode := range []string{"interrupted", "complete", "truncated-chunk"} {
		t.Run(mode, func(t *testing.T) {
			complete := mode == "complete"
			root := t.TempDir()
			h := New(root, root, "user-1", nil)
			defer h.Close()
			active := func() int {
				var reply struct{ Result struct{ Active int } }
				if err := json.Unmarshal(j.Encode(h.privateCall(j.New("domain", "media", "request", j.New("op", "activity")))), &reply); err != nil {
					t.Fatal(err)
				}
				return reply.Result.Active
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", true) }))
			defer server.Close()
			input, writer := io.Pipe()
			defer input.Close()
			defer writer.Close()
			directory := filepath.Join(root, "users", "user-1", "assets")
			header, _ := json.Marshal(map[string]any{"request": map[string]any{"directory": directory, "now": 123, "options": map[string]any{"id": "upload", "filename": "clip.mp4", "mimeType": "video/mp4", "stream": true}}})
			written := make(chan error, 1)
			go func() { _, err := writer.Write(append(header, '\n')); written <- err }()
			client := &http.Client{Timeout: 10 * time.Second}
			response, err := client.Post(server.URL+"/_clara/media/upload", "application/x-ndjson", input)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			if err := <-written; err != nil {
				t.Fatal(err)
			}
			decoder := json.NewDecoder(response.Body)
			var ready struct {
				Ready bool
				Media any
				Error string
			}
			if err := decoder.Decode(&ready); err != nil || !ready.Ready || ready.Media == nil {
				t.Fatalf("No admitted destination: %v %v", ready, err)
			}
			if active() != 1 {
				t.Fatal("Deployment idle check omitted the admitted upload")
			}
			payload := bytes.Repeat([]byte("video bytes α🌿"), 24000)
			length := uint32(len(payload))
			if mode == "truncated-chunk" {
				length += 100
			}
			frame := binary.BigEndian.AppendUint32(nil, length)
			if _, err := writer.Write(append(frame, payload...)); err != nil {
				t.Fatal(err)
			}
			if complete {
				if _, err := writer.Write(make([]byte, 4)); err != nil {
					t.Fatal(err)
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			var result struct {
				Result map[string]any
				Error  string
			}
			if err := decoder.Decode(&result); err != nil {
				t.Fatal(err)
			}
			if _, err := io.Copy(io.Discard, response.Body); err != nil {
				t.Fatal(err)
			}
			if active() != 0 {
				t.Fatal("Completed upload remained active")
			}
			if complete {
				if result.Error != "" || result.Result["id"] != "upload" || result.Result["url"] != "/api/assets/upload" {
					t.Fatalf("Native result: %v", result)
				}
				actual, err := os.ReadFile(filepath.Join(directory, "upload.mp4"))
				if err != nil || !bytes.Equal(actual, payload) {
					t.Fatalf("Published bytes: %q %v", actual, err)
				}
				if _, err := os.Stat(filepath.Join(directory, "upload.meta.json")); err != nil {
					t.Fatal(err)
				}
			} else {
				if result.Error == "" {
					t.Fatal("Interrupted body was accepted")
				}
				entries, err := os.ReadDir(directory)
				if err != nil || len(entries) != 0 {
					t.Fatalf("Partial files survived: %v %v", entries, err)
				}
			}
		})
	}
}
