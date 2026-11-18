package media

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Processing runs separately from catalogue queries so a codec cannot hold up
// healthy reads. Core supplies the authenticated media scope and executable paths.
func (e *Engine) Process(ctx context.Context, q Record, controls <-chan process.Control, emit func(process.Event) bool) (any, error) {
	return processMedia(ctx, q, controls, emit, e)
}

type processingStore interface {
	Visible(Record, string) ([]VisibleRecord, error)
	OpenSource(context.Context, Record, string) (*Source, error)
	Publish(string, io.Reader, Record, float64) (Record, error)
}

func (e *Engine) Publish(directory string, input io.Reader, opts Record, now float64) (Record, error) {
	return e.Catalog(directory).Publish(input, opts, now)
}

func processMedia(ctx context.Context, q Record, controls <-chan process.Control, emit func(process.Event) bool, store processingStore) (any, error) {
	workspace := text(q["workspace"])
	if err := checkWorkspace(workspace); err != nil {
		return nil, err
	}
	p := &processor{ctx: ctx, store: store, q: q, controls: controls, emit: emit}
	defer p.closeSources()
	defer func() {
		if p.workspace != "" {
			if err := CleanupWorkspace(p.workspace); err != nil {
				fmt.Fprintln(os.Stderr, "Media temporary cleanup needs repair:", err)
			} else {
				p.emit(process.Event{Type: "workspace-cleaned", Data: p.workspace})
			}
		}
	}()
	return p.operation()
}

func (p *processor) operation() (any, error) {
	q := p.q
	switch text(q["op"]) {
	case "extract-frame":
		return p.frame()
	case "stitch-videos":
		return p.stitch()
	case "upload-image":
		data, err := base64.StdEncoding.DecodeString(text(q["data"]))
		if err != nil {
			return nil, err
		}
		opts := object(q["options"])
		path, mime, err := p.normalize(data, text(opts["mimeType"]))
		if err != nil {
			return nil, err
		}
		opts["mimeType"] = mime
		if mime == "image/png" {
			opts["filename"] = replaceExtension(text(opts["filename"]), ".png")
		}
		opts["buffer"] = true
		return p.publish(path, opts)
	case "image-data-url":
		source, path, err := p.source(text(q["id"]))
		if err != nil {
			return nil, err
		}
		if source == nil {
			return nil, fmt.Errorf("Asset %q not found or unavailable: %w", text(q["id"]), syscall.ENOENT)
		}
		data, err := storage.ReadFile(path)
		if err != nil {
			return nil, err
		}
		mime := text(Sniff(data[:min(len(data), 64)]))
		if mime == "" {
			mime = text(source["mimeType"])
		}
		if RequiresImageConversion(mime) {
			path, mime, err = p.normalize(data, mime)
			if err != nil {
				return nil, err
			}
			data, err = storage.ReadFile(path)
			if err != nil {
				return nil, err
			}
		}
		if err = p.ctx.Err(); err != nil {
			return nil, err
		}
		return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), nil
	default:
		return nil, errors.New("Unknown media processing operation")
	}
}

type processor struct {
	ctx       context.Context
	store     processingStore
	q         Record
	controls  <-chan process.Control
	emit      func(process.Event) bool
	workspace string
	sources   []*Source
}

func (p *processor) closeSources() {
	for _, source := range p.sources {
		source.Close()
	}
}

// Reused assets and ordinary model reads need no temporary directory.
func (p *processor) temporary(name string) (string, error) {
	if p.workspace == "" {
		path := text(p.q["workspace"])
		if err := storage.Mkdir(path, 0700); err != nil {
			return "", err
		}
		p.workspace = path
		if !p.emit(process.Event{Type: "workspace", Data: path}) {
			return "", io.ErrClosedPipe
		}
	}
	return filepath.Join(p.workspace, name), nil
}

func checkWorkspace(path string) error {
	if filepath.Dir(path) != filepath.Clean(os.TempDir()) || !strings.HasPrefix(filepath.Base(path), "clara-media-") {
		return errors.New("Invalid media temporary directory")
	}
	return nil
}
func CleanupWorkspace(path string) error {
	if err := checkWorkspace(path); err != nil {
		return err
	}
	return storage.RemoveAll(path)
}
func (p *processor) run(file string, args []string, timeout time.Duration, limit int, stdout io.Writer) ([]byte, error) {
	out, err := process.Run(p.ctx, process.Command{File: file, Args: args, Timeout: timeout, MaxBuffer: limit, Stdout: stdout}, p.controls, p.emit)
	if err != nil {
		return nil, err
	}
	if out.Cancelled {
		return nil, p.ctx.Err()
	}
	if out.TimedOut {
		return nil, fmt.Errorf("%s timed out: %s", filepath.Base(file), out.Stderr)
	}
	if out.ExitCode == nil || *out.ExitCode != 0 {
		return nil, fmt.Errorf("%s failed: %s", filepath.Base(file), out.Stderr)
	}
	return out.Stdout, nil
}
func (p *processor) source(id string) (Record, string, error) {
	source, err := p.store.OpenSource(p.ctx, p.q, id)
	if err != nil || source == nil {
		return nil, "", err
	}
	p.sources = append(p.sources, source)
	return source.Record, source.Path(), nil
}

// Once a codec has produced its output, a transient source outage may delay
// publication but must not throw that output away or run the codec again.
func (p *processor) sourceRecord(id string) (Record, error) {
	return p.persist(func() (Record, error) {
		rows, err := p.store.Visible(p.q, id)
		if err != nil || len(rows) == 0 {
			return nil, err
		}
		return rows[0].Record, nil
	})
}
func (p *processor) videoSource(id string) (Record, string, error) {
	r, path, err := p.source(id)
	if err == nil && (r == nil || !strings.HasPrefix(text(r["mimeType"]), "video/")) {
		err = errors.New("Source must be an accessible video asset")
	}
	return r, path, err
}

type videoInfo struct {
	duration, width, height, fps float64
	audio                        bool
}

func (p *processor) inspect(id string) (videoInfo, error) {
	_, path, err := p.videoSource(id)
	if err != nil {
		return videoInfo{}, err
	}
	data, err := p.run(text(p.q["ffprobe"]), []string{"-v", "error", "-show_entries", "stream=codec_type,width,height,duration,avg_frame_rate:format=duration", "-of", "json", path}, 15*time.Second, 1024*1024, nil)
	if err != nil {
		return videoInfo{}, err
	}
	// Keep field names explicit: avg_frame_rate is a rational supplied by ffprobe.
	var raw struct {
		Streams []Record
		Format  Record
	}
	if err = json.Unmarshal(data, &raw); err != nil {
		return videoInfo{}, err
	}
	var result videoInfo
	for _, stream := range raw.Streams {
		if text(stream["codec_type"]) == "audio" {
			result.audio = true
		}
		if text(stream["codec_type"]) != "video" || result.width != 0 {
			continue
		}
		result.width, result.height = number(j.Number(stream["width"])), number(j.Number(stream["height"]))
		for _, v := range []any{stream["duration"], raw.Format["duration"]} {
			n := number(j.Number(v))
			if n > 0 && !math.IsInf(n, 0) && !math.IsNaN(n) {
				result.duration = n
				break
			}
		}
		rate := strings.Split(text(stream["avg_frame_rate"]), "/")
		numerator := number(j.Number(rate[0]))
		denominator := float64(1)
		if len(rate) > 1 {
			denominator = number(j.Number(rate[1]))
		}
		result.fps = numerator / denominator
		if result.fps <= 0 || math.IsNaN(result.fps) || math.IsInf(result.fps, 0) {
			result.fps = 24
		}
	}
	if result.duration <= 0 || result.width == 0 || result.height == 0 {
		return result, errors.New("Video has no valid video stream or duration")
	}
	return result, nil
}
func decimal(n float64) string  { return strconv.FormatFloat(n, 'f', -1, 64) }
func digest(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }

func (p *processor) frame() (any, error) {
	id, frame := text(p.q["id"]), text(p.q["frame"])
	source, path, err := p.videoSource(id)
	if err != nil {
		return nil, err
	}
	outputID := "video-frame-" + digest([]byte("v1:"+id+":"+text(source["sha256"])+":"+frame))
	if r, err := p.existing(outputID, "image/png"); err != nil || r != nil {
		return outputID, err
	}
	info, err := p.inspect(id)
	if err != nil {
		return nil, err
	}
	seek := float64(0)
	if frame == "middle" {
		seek = info.duration / 2
	} else if frame == "last" {
		seek = math.Max(0, info.duration-1)
	}
	args := []string{"-v", "error", "-nostdin", "-hwaccel", "none", "-threads", "1"}
	if seek > 0 {
		args = append(args, "-ss", decimal(seek))
	}
	args = append(args, "-i", path, "-map", "0:v:0", "-filter_threads", "1")
	if frame == "last" {
		args = append(args, "-vf", "reverse")
	}
	args = append(args, "-frames:v", "1", "-an", "-threads", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1")
	output, err := p.temporary("frame.png")
	if err != nil {
		return nil, err
	}
	f, err := storage.OpenFile(output, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	_, err = p.run(text(p.q["ffmpeg"]), args, time.Minute, 32*1024*1024, f)
	err = errors.Join(err, f.Close())
	if err != nil {
		return nil, err
	}
	infoFile, err := storage.Stat(output)
	if err != nil {
		return nil, err
	}
	if infoFile.Size() == 0 {
		return nil, errors.New("Video has no decodable reference frame")
	}
	if _, err = p.sourceRecord(id); err != nil {
		return nil, err
	}
	_, err = p.publish(output, Record{"id": outputID, "filename": "video-" + frame + "-frame.png", "mimeType": "image/png", "buffer": true, "source": "tool", "provenance": Record{"tool": "media_extract_frames", "parameters": Record{"source_asset_id": id, "frame": frame}}})
	return outputID, err
}
func (p *processor) existing(id, mime string) (Record, error) {
	source, err := p.store.OpenSource(p.ctx, p.q, id)
	if err != nil || source == nil {
		return nil, err
	}
	defer source.Close()
	r := source.Record
	info, err := source.File.Stat()
	if err != nil {
		return nil, err
	}
	if text(r["mimeType"]) != mime || !info.Mode().IsRegular() {
		return nil, errors.New("Saved derived media is unavailable")
	}
	return p.persist(func() (Record, error) {
		return r, source.Sync()
	})
}

func (p *processor) publish(path string, opts Record) (Record, error) {
	opts["recover"] = true
	return p.persist(func() (Record, error) {
		f, err := storage.OpenRegularFile(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		return p.store.Publish(text(p.q["directory"]), f, opts, float64(time.Now().UnixMilli()))
	})
}

// Retry only retained file/metadata publication, never the codec that produced it.
// Publish's recovery verifies existing bytes and preserves concurrent metadata edits.
func (p *processor) persist(write func() (Record, error)) (Record, error) {
	reported := false
	for {
		if err := p.ctx.Err(); err != nil {
			return nil, err
		}
		r, err := write()
		if err == nil {
			return r, nil
		}
		var published *PublishedError
		var errno syscall.Errno
		if !errors.As(err, &published) && (!errors.As(err, &errno) || errors.Is(err, os.ErrExist)) {
			return r, err
		}
		if !reported {
			fmt.Fprintln(os.Stderr, "Media publication retained; retrying storage:", err)
			reported = true
		}
		timer := time.NewTimer(250 * time.Millisecond)
		select {
		case <-timer.C:
		case <-p.ctx.Done():
			timer.Stop()
			return r, err
		}
	}
}

func (p *processor) stitch() (any, error) {
	ids := stringsIn(p.q["ids"])
	includeAudio := boolean(p.q["includeAudio"])
	filename := text(p.q["filename"])
	identities := []any{}
	paths := []string{}
	clips := []videoInfo{}
	for _, id := range ids {
		source, path, err := p.videoSource(id)
		if err != nil {
			return nil, err
		}
		identities = append(identities, []any{id, source["sha256"]})
		paths = append(paths, path)
		info, err := p.inspect(id)
		if err != nil {
			return nil, err
		}
		clips = append(clips, info)
	}
	if len(clips) == 0 {
		return nil, errors.New("No video clips supplied")
	}
	identity, _ := encode([]any{"v1", identities, includeAudio, filename})
	id := "stitched-video-" + digest(identity)
	width, height := math.Floor(clips[0].width/2)*2, math.Floor(clips[0].height/2)*2
	if width == 0 || height == 0 {
		return nil, errors.New("Video dimensions must be at least 2 pixels")
	}
	fps, duration, audio := clips[0].fps, float64(0), false
	for _, c := range clips {
		duration += c.duration
		audio = audio || c.audio
	}
	audio = audio && includeAudio
	result := Record{"asset_id": id, "duration_seconds": duration, "width": width, "height": height}
	if r, err := p.existing(id, "video/mp4"); err != nil || r != nil {
		return result, err
	}
	args := []string{"-v", "error", "-nostdin"}
	filters := []string{}
	concat := ""
	for i, clip := range clips {
		args = append(args, "-hwaccel", "none", "-threads", "1", "-i", paths[i])
		filters = append(filters, fmt.Sprintf("[%d:v:0]setpts=PTS-STARTPTS,scale=%s:%s:force_original_aspect_ratio=decrease,pad=%s:%s:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=%s,format=yuv420p[v%d]", i, decimal(width), decimal(height), decimal(width), decimal(height), decimal(fps), i))
		concat += fmt.Sprintf("[v%d]", i)
		if audio {
			if clip.audio {
				filters = append(filters, fmt.Sprintf("[%d:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=%s,asetpts=PTS-STARTPTS[a%d]", i, decimal(clip.duration), i))
			} else {
				filters = append(filters, fmt.Sprintf("anullsrc=r=48000:cl=stereo,atrim=duration=%s,asetpts=PTS-STARTPTS[a%d]", decimal(clip.duration), i))
			}
			concat += fmt.Sprintf("[a%d]", i)
		}
	}
	audioCount := 0
	if audio {
		audioCount = 1
	}
	concat += fmt.Sprintf("concat=n=%d:v=1:a=%d[video]", len(clips), audioCount)
	if audio {
		concat += "[audio]"
	}
	filters = append(filters, concat)
	args = append(args, "-filter_complex_threads", "1", "-filter_complex", strings.Join(filters, ";"), "-map", "[video]")
	if audio {
		args = append(args, "-map", "[audio]", "-c:a", "aac", "-b:a", "192k")
	} else {
		args = append(args, "-an")
	}
	output, err := p.temporary("movie.mp4")
	if err != nil {
		return nil, err
	}
	args = append(args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-threads", "1", "-movflags", "+faststart", output)
	if _, err := p.run(text(p.q["ffmpeg"]), args, 10*time.Minute, 1024*1024, nil); err != nil {
		return nil, err
	}
	for _, sourceID := range ids {
		if _, err := p.sourceRecord(sourceID); err != nil {
			return nil, err
		}
	}
	_, err = p.publish(output, Record{"id": id, "filename": filename, "mimeType": "video/mp4", "width": width, "height": height, "stream": true, "source": "tool", "provenance": Record{"tool": "media_stitch_videos", "parameters": Record{"ids": ids, "include_audio": includeAudio, "width": width, "height": height, "fps": fps}}})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// RequiresImageConversion identifies image containers normalized for model input.
func RequiresImageConversion(mime string) bool {
	return mime == "image/avif" || mime == "image/heic" || mime == "image/heif"
}
func replaceExtension(filename, ext string) string {
	base := filepath.Base(filename)
	stem := base
	if at := strings.LastIndexByte(base, '.'); at > 0 && base != ".." {
		stem = base[:at]
	}
	if stem == "" {
		stem = "image"
	}
	return stem + ext
}

type UnsupportedImageFormatError struct{ error }

func NewUnsupportedImageFormatError(message string) error {
	return &UnsupportedImageFormatError{errors.New(message)}
}

func (p *processor) normalize(data []byte, mime string) (string, string, error) {
	ext := Extension(mime)
	if ext == "" {
		ext = ".img"
	}
	input, err := p.temporary("input" + ext)
	if err != nil {
		return "", "", err
	}
	if err := storage.WriteBytes(input, data, 0600); err != nil {
		return "", "", err
	}
	if !RequiresImageConversion(mime) {
		return input, mime, nil
	}
	output := filepath.Join(p.workspace, "output.png")
	commands := []struct {
		file string
		args []string
	}{
		{text(p.q["ffmpeg"]), []string{"-y", "-hide_banner", "-loglevel", "error", "-i", input, "-frames:v", "1", "-pix_fmt", "rgb24", output}},
		{"magick", []string{input, output}}, {"convert", []string{input, output}},
	}
	failures := []string{}
	for _, command := range commands {
		_, err := p.run(command.file, command.args, time.Minute, 1024*1024, nil)
		if err == nil {
			var f *os.File
			f, err = storage.OpenRegularFile(output)
			if err == nil {
				err = f.Close()
			}
		}
		if err == nil {
			return output, "image/png", nil
		}
		if p.ctx.Err() != nil {
			return "", "", p.ctx.Err()
		}
		if errors.Is(err, exec.ErrNotFound) || os.IsNotExist(err) {
			continue
		}
		failures = append(failures, command.file+": "+err.Error())
	}
	message := strings.Join(failures, "; ")
	if message == "" {
		message = "no image conversion tool is installed"
	}
	return "", "", &UnsupportedImageFormatError{fmt.Errorf("Failed to convert uploaded %s image for the local vision model: %s", mime, message)}
}
