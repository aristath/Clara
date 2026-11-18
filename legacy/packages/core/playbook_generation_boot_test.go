package core

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Execute bundled playbooks against controlled image and video APIs.
// Neither provider performs inference or requires a Node application runtime.
func prepareNativeGenerationBoot(t *testing.T, family, root, app, repository, programs string, files map[string][]byte) (string, func()) {
	t.Helper()
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Fatal("Python is a supported external image dependency", err)
	}
	if err := os.Symlink(python, filepath.Join(programs, "python3")); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"identity-seeds", "generation-references", "generate-clara-image", "generate-clara-video"} {
		if err := os.CopyFS(filepath.Join(root, "playbooks", id), os.DirFS(filepath.Join(repository, "data", "playbooks", id))); err != nil {
			t.Fatal(err)
		}
	}
	const pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
	var mu sync.Mutex
	jobs := map[string]*j.Object{}
	posts := 0
	imagePosts := 0
	images := map[string]*j.Object{}
	video := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		reply := func(status int, value any) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = w.Write(j.Encode(value))
		}

		if strings.HasPrefix(r.URL.Path, "/api/") {
			if r.Header.Get("Authorization") != "Bearer controlled-token" {
				reply(401, j.New("error", "Unauthorized"))
				return
			}
			if r.Method == "POST" && r.URL.Path == "/api/jobs" {
				raw, _ := io.ReadAll(r.Body)
				value, err := j.Decode(raw)
				request := obj(value)
				id, _ := request.Get("requestId").(string)
				if err != nil || id == "" || request.Get("prompt") != "Controlled image α🐾" {
					t.Error("Invalid image client request", string(raw))
					reply(400, j.New("error", "Invalid image"))
					return
				}
				if images[id] != nil {
					reply(200, images[id])
					return
				}
				imagePosts++
				data, _ := base64.StdEncoding.DecodeString(pixels)
				images[id] = j.New("id", id, "requestHash", "controlled", "request", request, "status", "succeeded", "resolved", j.New("prompt", request.Get("prompt"), "modelId", "krea", "model", "controlled.safetensors", "settings", j.New("width", 1, "height", 1, "seed", 42), "adapters", []any{}, "references", []any{}), "output", j.New("sha256", fmt.Sprintf("%x", sha256.Sum256(data)), "size", len(data)))
				reply(202, images[id])
				return
			}
			path := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/jobs/"), "/")
			if r.Method == "POST" && len(path) == 2 && path[1] == "links" {
				reply(201, j.New("id", "link"))
				return
			}
			if r.Method == "GET" && len(path) == 2 && path[1] == "image" {
				data, _ := base64.StdEncoding.DecodeString(pixels)
				w.Write(data)
				return
			}
			if r.Method == "GET" && len(path) == 1 {
				if row := images[path[0]]; row != nil {
					reply(200, row)
				} else {
					reply(404, j.New("error", "Not found"))
				}
				return
			}
			t.Error("Unexpected image API call", r.Method, r.URL.Path)
			reply(500, j.New("error", "Unexpected image request"))
			return
		}
		if r.Method == "GET" && r.URL.Path == "/health" {
			reply(200, j.New("backend", "CUDA ComfyUI", "capabilities", j.New("api_version", 3), "model", "minimax_h3_ref2va_pruned-Q4_K_M.gguf", "encoder", "qwen3vl_32b_minimax_h3-Q4_K_M.gguf"))
			return
		}
		if r.Method == "POST" && r.URL.Path == "/jobs" {
			data, err := io.ReadAll(r.Body)
			value, decodeErr := j.Decode(data)
			request := obj(value)
			id, _ := request.Get("id").(string)
			if err != nil || decodeErr != nil || id == "" || filepath.Base(id) != id || request.Get("model") != "minimax-h3" || request.Get("prompt") != "Controlled video α🐾" {
				t.Error("bundled helper changed the frozen video request", err, decodeErr, string(data))
				reply(400, j.New("error", "Invalid controlled request"))
				return
			}
			posts++
			if jobs[id] != nil {
				t.Error("accepted video was submitted again")
				reply(409, j.New("error", "Already accepted"))
				return
			}
			directory := filepath.Join(root, "controlled-video", id)
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Error(err)
				return
			}
			image, _ := base64.StdEncoding.DecodeString(pixels)
			for name, data := range map[string][]byte{"video.mp4": []byte("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"), "preview.png": image} {
				if err := os.WriteFile(filepath.Join(directory, name), data, 0600); err != nil {
					t.Error(err)
					return
				}
			}
			jobs[id] = j.New("id", id, "status", "succeeded", "result", j.New("video_path", filepath.Join(directory, "video.mp4"), "thumbnail_path", filepath.Join(directory, "preview.png"), "width", 576, "height", 320, "fps", 24, "frames", 97, "duration_seconds", 4, "seed", 42))
			reply(202, j.New("id", id, "status", "running"))
			return
		}
		if r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/jobs/") {
			if job := jobs[strings.TrimPrefix(r.URL.Path, "/jobs/")]; job != nil {
				reply(200, job)
			} else {
				reply(404, j.New())
			}
			return
		}
		t.Error("unexpected Node-free video effect", r.Method, r.URL.Path)
		reply(500, j.New("error", "Unexpected controlled effect"))
	}))
	t.Cleanup(video.Close)
	config, err := j.Decode(files[filepath.Join(app, "data", "runtime.json")])
	if err != nil {
		t.Fatal(err)
	}
	obj(config).Set("services", j.New("videoBaseUrl", video.URL, "inferenceGpuReleaseUrl", ""))
	files[filepath.Join(root, "shared/image-app.json")] = j.Encode(j.New("baseUrl", video.URL, "token", "controlled-token"))
	files[filepath.Join(app, "data", "runtime.json")] = j.Encode(config)
	sources := map[string]string{
		"identity": `
const identity=JSON.parse(await runPlaybook("identity-seeds",{prompt:"Controlled scene",purpose:"home-setting"}));
if(!Array.isArray(identity)||identity.length!==0)throw new Error("Empty caller-owned setting changed");`,
		"references": `
const references=JSON.parse(await runPlaybook("generation-references",{prompt:"Controlled scene",entities:[]}));
if(!Array.isArray(references.reference_ids)||references.reference_ids.length!==0||!references.prompt.includes("Controlled scene"))throw new Error("Native reference composition changed: "+JSON.stringify(references));`,
		"image": `
const image=JSON.parse(await runPlaybook("generate-clara-image",{prompt:"Controlled image α🐾",model:"krea",presets:[]}));
if(!image.result?.ok||image.result.attachments?.length!==1||typeof image.result.data?.asset_id!=="string")throw new Error("Native bundled image failed: "+JSON.stringify(image));`,
		"video": `
const video=JSON.parse(await runPlaybook("generate-clara-video",{prompt:"Controlled video α🐾",model:"minimax-h3"}));
if(!video.result?.ok||video.result.attachments?.length!==1||typeof video.result.data?.asset_id!=="string")throw new Error("Native bundled video failed: "+JSON.stringify(video));`,
	}
	return sources[family], func() {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		expectedImages, expectedVideos := 0, 0
		if family == "image" {
			expectedImages = 1
		}
		if family == "video" {
			expectedVideos = 1
		}
		if imagePosts != expectedImages || len(images) != expectedImages || posts != expectedVideos || len(jobs) != expectedVideos {
			t.Fatal("Bundled helpers repeated or lost dispatch", imagePosts, posts)
		}
		entries, err := os.ReadDir(programs)
		if err != nil || len(entries) != 1 || entries[0].Name() != "python3" {
			t.Fatal("helper required a Node application runtime", err)
		}
	}
}
