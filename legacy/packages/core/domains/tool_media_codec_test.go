package domains

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	_ "image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func videoToolFixture(t *testing.T) *Handler {
	t.Helper()
	h := New(t.TempDir(), editableContextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatal(err)
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.appRoot, "data/runtime.json"), j.Encode(j.New("media", j.New("ffmpeg", ffmpeg, "ffprobe", ffprobe))), 0600); err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	args := []string{"-v", "error"}
	for _, color := range []string{"red", "lime", "blue"} {
		args = append(args, "-f", "lavfi", "-i", "color=c="+color+":s=64x48:r=5:d=0.4")
	}
	args = append(args, "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=3", "-filter_complex_threads", "1", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", filepath.Join(directory, "colors.mp4"))
	if output, err := exec.CommandContext(t.Context(), ffmpeg, args...).CombinedOutput(); err != nil {
		t.Fatal(err, string(output))
	}
	args = []string{"-v", "error", "-f", "lavfi", "-i", "color=c=yellow:s=32x48:r=10:d=0.4", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", filepath.Join(directory, "portrait.mp4")}
	if output, err := exec.CommandContext(t.Context(), ffmpeg, args...).CombinedOutput(); err != nil {
		t.Fatal(err, string(output))
	}
	for _, id := range []string{"colors", "portrait"} {
		data, err := os.ReadFile(filepath.Join(directory, id+".mp4"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := h.media.Publish(filepath.Join(h.root, "users/user-1/assets"), bytes.NewReader(data), media.Record{"id": id, "filename": id + ".mp4", "mimeType": "video/mp4", "buffer": true}, 1000); err != nil {
			t.Fatal(err)
		}
	}
	return h
}

// Exercise Core's real preparation/result projection and its existing codec
// owner directly. Retained-host admission/coalescing is covered separately.
func runVideoTool(t *testing.T, h *Handler, user, name string, args *j.Object) *j.Object {
	t.Helper()
	fields := j.New("callId", uuid())
	for range 24 {
		reply := h.InvokeTool(t.Context(), user, name, args, fields)
		next := objectValue(reply.Get("next"))
		if next == nil || next.Get("completed") != nil || reply.Has("error") {
			return reply
		}
		fields.Set("next", next)
		fields.Del("outcome")
		if effect := objectValue(next.Get("effect")); effect != nil {
			if effect.Get("kind") != "media-process" {
				t.Fatal("video tool requested unrelated action", string(j.Encode(effect)))
			}
			request := h.mediaScope(user)
			for key, value := range plainMedia(effect.Get("request")).(media.Record) {
				request[key] = value
			}
			value, err := h.runMediaCodec(t.Context(), request, func(process.Event) error { return nil })
			outcome := j.New("result", orderedMedia(value))
			if err != nil {
				outcome = j.New("error", err.Error())
			}
			fields.Set("outcome", outcome)
		}
	}
	t.Fatal("video preparation/results did not settle")
	return nil
}

func framePixels(t *testing.T, row *j.Object) image.Image {
	t.Helper()
	data, err := os.ReadFile(stringValue(row.Get("path")))
	if err != nil {
		t.Fatal(err)
	}
	pixels, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return pixels
}

func TestVideoFrameToolKeepsActualPixelsOrderCacheAndInputSafety(t *testing.T) {
	t.Parallel()
	h := videoToolFixture(t)
	args := j.New("id", "colors", "frames", []any{"last", "first", "middle"})
	reply := runVideoTool(t, h, "user-1", "media_extract_frames", args)
	result := objectValue(reply.Get("result"))
	frames := values(objectValue(result.Get("data")).Get("frames"))
	if reply.Has("error") || result.Get("ok") != true || len(frames) != 3 || len(values(result.Get("attachments"))) != 3 {
		t.Fatal(string(j.Encode(reply)))
	}
	for index, value := range frames {
		row := objectValue(value)
		pixels := framePixels(t, row)
		r, g, b, _ := pixels.At(32, 24).RGBA()
		channels := []uint32{r >> 8, g >> 8, b >> 8}
		channel := []int{2, 0, 1}[index]
		if row.Get("frame") != []string{"last", "first", "middle"}[index] || contextNumber(row.Get("width")) != 64 || contextNumber(row.Get("height")) != 48 || channels[channel] < 200 || channels[(channel+1)%3] > 20 || objectValue(values(result.Get("attachments"))[index]).Get("assetId") != row.Get("asset_id") {
			t.Fatal("frame selection/pixels/projection changed", string(j.Encode(row)), channels)
		}
	}
	repeat := runVideoTool(t, h, "user-1", "media_extract_frames", args)
	if repeat.Has("error") || !j.DeepEqual(objectValue(repeat.Get("result")).Get("data"), result.Get("data")) {
		t.Fatal("frame cache reallocated media", string(j.Encode(repeat)))
	}
	for _, selection := range []any{[]any{}, []any{"first", "first"}, []any{"last", "unknown"}, j.New(), false, nil} {
		if r := runVideoTool(t, h, "user-1", "media_extract_frames", j.New("id", "colors", "frames", selection)); !r.Has("error") {
			t.Fatal("malformed frame selection accepted", string(j.Encode(r)))
		}
	}
	if r := runVideoTool(t, h, "user-2", "media_extract_frames", j.New("id", "colors")); !r.Has("error") || !strings.Contains(stringValue(r.Get("error")), "accessible video") {
		t.Fatal("video frame crossed profile", string(j.Encode(r)))
	}
}

func TestVideoStitchToolKeepsOrderGeometryAudioSilenceAndRepeatedClips(t *testing.T) {
	t.Parallel()
	h := videoToolFixture(t)
	args := j.New("ids", []any{"colors", "portrait"}, "filename", "a-movie.mp4")
	reply := runVideoTool(t, h, "user-1", "media_stitch_videos", args)
	data := objectValue(objectValue(reply.Get("result")).Get("data"))
	if reply.Has("error") || contextNumber(data.Get("width")) != 64 || contextNumber(data.Get("height")) != 48 || math.Abs(contextNumber(data.Get("duration_seconds"))-1.6) > .01 {
		t.Fatal("stitch dimensions/duration changed", string(j.Encode(reply)))
	}
	path := stringValue(data.Get("path"))
	probe, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path).Output()
	if err != nil || !strings.Contains(string(probe), `"codec_type": "audio"`) || !strings.Contains(string(probe), `"avg_frame_rate": "5/1"`) {
		t.Fatal("stitch dropped audio/frame rate", string(probe), err)
	}
	silence, err := exec.CommandContext(t.Context(), "ffmpeg", "-v", "error", "-i", path, "-ss", "1.4", "-t", "0.15", "-map", "0:a:0", "-ac", "1", "-f", "f32le", "pipe:1").Output()
	if err != nil || len(silence) == 0 {
		t.Fatal("silent clip has no padded samples", err)
	}
	for offset := 0; offset+4 <= len(silence); offset += 4 {
		if math.Abs(float64(math.Float32frombits(binary.LittleEndian.Uint32(silence[offset:])))) >= .001 {
			t.Fatal("silent clip inherited previous audio")
		}
	}
	frames := runVideoTool(t, h, "user-1", "media_extract_frames", j.New("id", data.Get("asset_id")))
	ends := values(objectValue(objectValue(frames.Get("result")).Get("data")).Get("frames"))
	if frames.Has("error") || len(ends) != 2 {
		t.Fatal(string(j.Encode(frames)))
	}
	first := framePixels(t, objectValue(ends[0]))
	last := framePixels(t, objectValue(ends[1]))
	r, _, _, _ := first.At(32, 24).RGBA()
	lr, lg, lb, _ := last.At(32, 24).RGBA()
	br, bg, bb, _ := last.At(0, 0).RGBA()
	if r>>8 < 200 || lr>>8 < 200 || lg>>8 < 200 || lb>>8 > 20 || br>>8 > 20 || bg>>8 > 20 || bb>>8 > 20 {
		t.Fatal("stitch order or aspect padding changed")
	}
	if repeated := runVideoTool(t, h, "user-1", "media_stitch_videos", args); repeated.Has("error") || !j.DeepEqual(objectValue(repeated.Get("result")).Get("data"), data) {
		t.Fatal("movie cache changed its identity", string(j.Encode(repeated)))
	}
	for index, args := range []*j.Object{j.New("ids", []any{"portrait", "colors"}, "include_audio", false), j.New("ids", []any{"portrait", "portrait"})} {
		r := runVideoTool(t, h, "user-1", "media_stitch_videos", args)
		d := objectValue(objectValue(r.Get("result")).Get("data"))
		if r.Has("error") || contextNumber(d.Get("width")) != 32 || contextNumber(d.Get("height")) != 48 {
			t.Fatal("reversed/repeated stitch rejected", string(j.Encode(r)))
		}
		probe, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-show_streams", "-of", "json", stringValue(d.Get("path"))).Output()
		if err != nil || strings.Contains(string(probe), `"codec_type": "audio"`) {
			t.Fatal("silent movie gained audio", string(probe), err)
		}
		if index == 0 {
			extracted := runVideoTool(t, h, "user-1", "media_extract_frames", j.New("id", d.Get("asset_id")))
			rows := values(objectValue(objectValue(extracted.Get("result")).Get("data")).Get("frames"))
			if extracted.Has("error") || len(rows) != 2 {
				t.Fatal(string(j.Encode(extracted)))
			}
			r, g, _, _ := framePixels(t, objectValue(rows[0])).At(16, 24).RGBA()
			_, _, blue, _ := framePixels(t, objectValue(rows[1])).At(16, 24).RGBA()
			if r>>8 < 200 || g>>8 < 200 || blue>>8 < 200 {
				t.Fatal("reversed clip order did not reach output pixels")
			}
		} else if math.Abs(contextNumber(d.Get("duration_seconds"))-.8) > .01 {
			t.Fatal("intentional repeated clip lost duration", string(j.Encode(d)))
		}
	}
}

func TestVideoToolsRejectInvalidSourcesSelectionsAndNamesBeforePublication(t *testing.T) {
	t.Parallel()
	h := videoToolFixture(t)
	publishToolMedia(t, h, "still", "still.png", nil)
	publishToolMedia(t, h, "damaged", "damaged.mp4", media.Record{"mimeType": "video/mp4"})
	for _, user := range []string{"user-1", "user-2"} {
		for _, id := range []string{"still", "damaged"} {
			if reply := runVideoTool(t, h, user, "media_extract_frames", j.New("id", id)); !reply.Has("error") {
				t.Fatal("non-video/damaged/foreign source generated frames", user, id, string(j.Encode(reply)))
			}
		}
	}
	for _, ids := range []any{[]any{}, []any{"portrait"}, "portrait", []any{"portrait", nil}} {
		if reply := runVideoTool(t, h, "user-1", "media_stitch_videos", j.New("ids", ids)); !reply.Has("error") {
			t.Fatal("invalid clip collection admitted", string(j.Encode(reply)))
		}
	}
	for _, filename := range []string{"../movie.mp4", "movie.mkv"} {
		if reply := runVideoTool(t, h, "user-1", "media_stitch_videos", j.New("ids", []any{"portrait", "portrait"}, "filename", filename)); !reply.Has("error") {
			t.Fatal("invalid movie name admitted", string(j.Encode(reply)))
		}
	}
	if reply := runVideoTool(t, h, "user-2", "media_stitch_videos", j.New("ids", []any{"portrait", "portrait"})); !reply.Has("error") {
		t.Fatal("foreign clips stitched", string(j.Encode(reply)))
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if reply := h.InvokeTool(cancelled, "user-1", "media_extract_frames", j.New("id", "colors"), j.New("callId", "cancelled")); !reply.Has("error") {
		t.Fatal("cancelled extraction admitted")
	}
	if page := objectValue(mediaToolResult(t, h, "user-1", "media_list", j.New()).Get("data")); contextNumber(page.Get("total")) != 4 {
		t.Fatal("rejected video operation published output", string(j.Encode(page)))
	}
}
