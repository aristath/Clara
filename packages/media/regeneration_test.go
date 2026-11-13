package media

import (
	"reflect"
	"testing"
)

func TestRegenerationKeepsFrozenImageSourceSettingsAndVideoReferences(t *testing.T) {
	generation := Record{"pipeline": Record{"id": "frozen", "render": "render.py", "sources": Record{"render.py": "original"}}, "settings": Record{"model_id": "krea", "prompt": "Identity. Scene. Style.", "style": nil, "adapters": []any{}, "explicit": false}}
	image := Record{"tool": "generate_image", "prompt": "Identity. Scene. Style.", "parameters": Record{"model_id": "krea", "model": "checkpoint", "prompt": "Original scene", "image_generation": generation}}
	before := cloneRecord(image)
	result, err := RegenerationInput("image/png", image)
	want := Record{"name": "generate_image", "args": Record{"model": "krea", "prompt": "Original scene", "image_generation": generation}}
	if err != nil || !reflect.DeepEqual(result, want) || !reflect.DeepEqual(image, before) {
		t.Fatal("frozen generation changed", result, err)
	}
	object(object(object(result["args"])["image_generation"])["settings"])["prompt"] = "Caller edit"
	if !reflect.DeepEqual(image, before) {
		t.Fatal("returned settings alias original source")
	}
	image["tool"] = "edit_image"
	p := object(image["parameters"])
	p["instruction"], p["input_path"] = "Make the sky blue", "/original.png"
	result, err = RegenerationInput("image/png", image)
	if err != nil || result["name"] != "edit_image" || object(result["args"])["instruction"] != "Make the sky blue" || object(result["args"])["input_path"] != "/original.png" {
		t.Fatal(result, err)
	}
	delete(p, "input_path")
	if _, err := RegenerationInput("image/png", image); err == nil {
		t.Fatal("source-less edit regenerated")
	}
	image["tool"] = "generate_image"
	delete(p, "model_id")
	p["model"] = "qwen-image-2.1-UC-int8_convrot.safetensors"
	if _, err := RegenerationInput("image/png", image); err == nil {
		t.Fatal("checkpoint filename guessed as model ID")
	}
	video := Record{"tool": "generate_video", "parameters": Record{"model": "wan-remix", "prompt": "Saved identity\n\nWaving", "width": 544, "height": 736, "steps": 8, "guidance": 1, "seed": 123, "duration_seconds": float64(49) / 16, "frames": 49, "fps": 16, "start_frame": "start", "end_frame": "end", "references": []any{Record{}, Record{}}, "shift_high": 8, "switch_step": 4, "tiled_vae": true}}
	before = cloneRecord(video)
	result, err = RegenerationInput("video/mp4", video)
	args := object(result["args"])
	if err != nil || args["prompt"] != object(video["parameters"])["prompt"] || args["seed"] != -1 || args["frames"] != 49 || args["fps"] != 16 || args["shift_high"] != 8 || args["tiled_vae"] != true || !reflect.DeepEqual(video, before) {
		t.Fatal("saved timing/reference inputs changed", result, err)
	}
	p = object(video["parameters"])
	p["model"] = "minimax-h3"
	delete(p, "start_frame")
	delete(p, "end_frame")
	for _, key := range []string{"reference_images", "reference_videos", "reference_audios"} {
		p[key] = []any{key + "-1", key + "-2"}
	}
	p["references"] = []any{Record{}, Record{}, Record{}, Record{}, Record{}, Record{}}
	p["include_audio"] = true
	result, err = RegenerationInput("video/mp4", video)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"reference_images", "reference_videos", "reference_audios", "include_audio"} {
		if !reflect.DeepEqual(object(result["args"])[key], p[key]) {
			t.Fatal("ordered references changed", key, result)
		}
	}
	for _, bad := range []struct {
		mime string
		p    Record
	}{
		{"image/png", nil}, {"image/png", video}, {"audio/wav", video}, {"video/mp4", Record{"tool": "upload", "parameters": p}},
		{"video/mp4", Record{"tool": "generate_video", "parameters": cloneRecord(p)}},
	} {
		if bad.p != nil && bad.p["tool"] == "generate_video" {
			delete(object(bad.p["parameters"]), "reference_images")
		}
		if _, err := RegenerationInput(bad.mime, bad.p); err == nil {
			t.Fatal("unsupported or incomplete regeneration accepted", bad)
		}
	}
}
