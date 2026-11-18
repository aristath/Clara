package media

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if process.Child() != nil {
			os.Exit(127)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestModelReadNeedsNoTemporaryFilesAndRetainsMissingAssetCode(t *testing.T) {
	e := NewEngine()
	root := t.TempDir()
	data, err := os.ReadFile("testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.Catalog(root).Publish(bytes.NewReader(data), Record{"id": "image", "filename": "source.png", "mimeType": "image/png", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(os.TempDir(), "clara-media-"+filepath.Base(root))
	q := Record{"op": "image-data-url", "id": "image", "directory": root, "workspace": workspace}
	value, err := e.Process(context.Background(), q, nil, func(event process.Event) bool {
		t.Errorf("Ordinary read created temporary state: %s", event.Type)
		return true
	})
	if err != nil || value != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(data) {
		t.Fatal(value, err)
	}
	if _, err := os.Stat(workspace); !os.IsNotExist(err) {
		t.Fatal("Ordinary read created a workspace", err)
	}
	q["id"] = "missing"
	_, err = e.Process(context.Background(), q, nil, func(process.Event) bool { return true })
	if !errors.Is(err, syscall.ENOENT) || number(ErrorReply(err)["errno"]) != -2 {
		t.Fatal("Missing asset no longer follows the model's unavailable-media path", err)
	}
}

func TestConvertedImageNames(t *testing.T) {
	for name, expected := range map[string]string{"sample.AVIF": "sample.png", ".avif": ".avif.png", "a.b.heif": "a.b.png", "no-extension": "no-extension.png"} {
		if result := replaceExtension(name, ".png"); result != expected {
			t.Fatalf("%q converted to %q instead of %q", name, result, expected)
		}
	}
}

func TestProbeNormalizesNumbersAndRationalFrameRate(t *testing.T) {
	root, e := t.TempDir(), NewEngine()
	if _, err := e.Catalog(root).Publish(strings.NewReader("probe fixture"), Record{"id": "clip", "filename": "clip.mp4", "mimeType": "video/mp4"}, 1); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(root, "probe")
	if err := os.WriteFile(script, []byte(`#!/bin/sh
printf '%s' '{"streams":[{"codec_type":"video","width":"96","height":64,"duration":"N/A","avg_frame_rate":"30000/1001"},{"codec_type":"audio"}],"format":{"duration":" 0.75 "}}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	controls := make(chan process.Control, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	p := &processor{ctx: ctx, store: e, q: Record{"directory": root, "ffprobe": script}, controls: controls, emit: func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	}}
	defer p.closeSources()
	info, err := p.inspect("clip")
	if err != nil || info.duration != .75 || info.width != 96 || info.height != 64 || info.fps != float64(30000)/1001 || !info.audio {
		t.Fatal(info, err)
	}
}

func TestImageConverterFallbacks(t *testing.T) {
	png, err := os.ReadFile("testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, ffmpeg, magick, convert, order string
		fails                                bool
	}{
		{"configured converter", "copy", "", "", "ffmpeg", false},
		{"missing first converter", "", "copy", "", "magick", false},
		{"failed converters", "exit 1", "exit 1", "copy", "ffmpegmagickconvert", false},
		{"successful exit without output", "exit 0", "copy", "", "ffmpegmagick", false},
		{"no usable converter", "exit 1", "exit 1", "exit 1", "ffmpegmagickconvert", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			input := filepath.Join(root, "source.png")
			if err := os.WriteFile(input, png, 0600); err != nil {
				t.Fatal(err)
			}
			log := filepath.Join(root, "calls")
			for name, body := range map[string]string{"ffmpeg": tc.ffmpeg, "magick": tc.magick, "convert": tc.convert} {
				if body == "" {
					continue
				}
				if body == "copy" {
					body = "for output in \"$@\"; do :; done\n/bin/cp '" + input + "' \"$output\""
				}
				file := name
				if name == "ffmpeg" {
					file = "selected-ffmpeg"
				}
				if err := os.WriteFile(filepath.Join(root, file), []byte("#!/bin/sh\nprintf '"+name+"' >> '"+log+"'\n"+body+"\n"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", root)
			controls := make(chan process.Control, 1)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			workspace := filepath.Join(root, "processing")
			p := &processor{ctx: ctx, q: Record{"workspace": workspace, "ffmpeg": filepath.Join(root, "selected-ffmpeg")}, controls: controls, emit: func(event process.Event) bool {
				if event.Type == "started" {
					controls <- process.Control{Type: "admit"}
				}
				return true
			}}
			path, mime, err := p.normalize([]byte("input fixture"), "image/heif")
			var unsupported *UnsupportedImageFormatError
			if tc.fails {
				if !errors.As(err, &unsupported) || ErrorReply(err)["code"] != "UNSUPPORTED_IMAGE_FORMAT" {
					t.Fatal(err)
				}
			} else {
				if err != nil || mime != "image/png" {
					t.Fatal(mime, err)
				}
				if output, err := os.ReadFile(path); err != nil || !bytes.Equal(output, png) {
					t.Fatal("Converted output was not preserved", err)
				}
			}
			if calls, err := os.ReadFile(log); err != nil || string(calls) != tc.order {
				t.Fatalf("Fallback order %q, expected %q: %v", calls, tc.order, err)
			}
		})
	}
}

func TestProcessingRetainsProducedFrameThroughPublicationFailure(t *testing.T) {
	restoreIO(t)
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatal(err)
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	directory := filepath.Join(root, "assets")
	e := NewEngine()
	data, err := os.ReadFile("testdata/processing/clip-a.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = e.Catalog(directory).Publish(bytes.NewReader(data), Record{"id": "clip-a", "filename": "clip.mp4", "mimeType": "video/mp4", "source": "upload", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	count := filepath.Join(root, "count")
	script := filepath.Join(root, "codec")
	if err = os.WriteFile(script, []byte("#!/bin/sh\nprintf x >> '"+count+"'\nexec '"+ffmpeg+"' \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(os.TempDir(), "clara-media-"+filepath.Base(root))
	controls := make(chan process.Control, 1)
	failed := false
	syncFile = func(f *os.File) error {
		info, err := f.Stat()
		if err != nil {
			return err
		}
		if info.IsDir() && !failed {
			failed = true
			return syscall.EIO
		}
		return f.Sync()
	}
	value, err := e.Process(context.Background(), Record{"op": "extract-frame", "id": "clip-a", "frame": "middle", "directory": directory, "owner": "user-1", "ffmpeg": script, "ffprobe": ffprobe, "workspace": workspace}, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
	if !failed {
		t.Fatal("Publication fault was not exercised")
	}
	if raw, err := os.ReadFile(count); err != nil || string(raw) != "x" {
		t.Fatalf("Codec repeated: %q %v", raw, err)
	}
	id := value.(string)
	row, err := e.Catalog(directory).Get(id)
	if err != nil || row == nil || number(row["width"]) != 96 || number(row["height"]) != 64 {
		t.Fatal(row, err)
	}
	if _, err = os.Stat(workspace); !os.IsNotExist(err) {
		t.Fatal("Workspace remained", err)
	}
	if !strings.HasPrefix(id, "video-frame-") {
		t.Fatal(value)
	}
}

func TestProducedFrameWaitsForOriginalSourceWithoutRepeatingCodec(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatal(err)
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Fatal(err)
	}
	root, owner := t.TempDir(), NewOwner()
	directory, held := filepath.Join(root, "assets"), filepath.Join(root, "held")
	data, err := os.ReadFile("testdata/processing/clip-a.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = owner.Publish(directory, bytes.NewReader(data), Record{"id": "clip-a", "filename": "clip.mp4", "mimeType": "video/mp4"}, 1); err != nil {
		t.Fatal(err)
	}
	count, marker, codec := filepath.Join(root, "count"), filepath.Join(root, "ready"), filepath.Join(root, "codec")
	script := "#!/bin/sh\nprintf x >> '" + count + "'\n'" + ffmpeg + "' \"$@\" || exit $?\n/bin/mv '" + directory + "' '" + held + "'\n/bin/mkdir '" + directory + "'\nprintf foreign > '" + directory + "/clip-a.mp4'\nprintf ready > '" + marker + "'\n"
	if err = os.WriteFile(codec, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	type outcome struct {
		value any
		err   error
	}
	finished := make(chan outcome, 1)
	controls := make(chan process.Control, 1)
	go func() {
		value, err := owner.Process(ctx, Record{"op": "extract-frame", "id": "clip-a", "frame": "middle", "directory": directory, "ffmpeg": codec, "ffprobe": ffprobe, "workspace": filepath.Join(os.TempDir(), "clara-media-"+filepath.Base(root))}, controls, func(event process.Event) bool {
			if event.Type == "started" {
				controls <- process.Control{Type: "admit"}
			}
			return true
		})
		finished <- outcome{value, err}
	}()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err = os.Stat(marker); err == nil {
			break
		}
		select {
		case result := <-finished:
			t.Fatalf("Codec ended before source interruption: %v %v", result.value, result.err)
		case <-ctx.Done():
			t.Fatal("Codec never reached the source interruption")
		case <-ticker.C:
		}
	}
	select {
	case result := <-finished:
		t.Fatalf("Produced output was discarded during source outage: %v %v", result.value, result.err)
	case <-time.After(300 * time.Millisecond):
	}
	if data, err = os.ReadFile(filepath.Join(directory, "clip-a.mp4")); err != nil || string(data) != "foreign" {
		t.Fatalf("Replacement source changed: %q %v", data, err)
	}
	if err = os.RemoveAll(directory); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-finished:
		if result.err != nil {
			t.Fatal(result.err)
		}
		row, err := owner.Run(Record{"op": "get", "directory": directory, "id": result.value})
		if err != nil || row == nil {
			t.Fatal("Produced frame unavailable", row, err)
		}
	case <-ctx.Done():
		t.Fatal("Produced frame did not recover after original storage returned")
	}
	if data, err = os.ReadFile(count); err != nil || string(data) != "x" {
		t.Fatalf("Accepted codec repeated: %q %v", data, err)
	}
}

func processContractMedia(ctx context.Context, owner *Owner, q Record) (any, error) {
	controls := make(chan process.Control, 1)
	return owner.Process(ctx, q, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
}

func TestProcessingSettlesOutputWhenSourceMetadataDisappears(t *testing.T) {
	for _, kind := range []string{"extract-frame", "stitch-videos"} {
		t.Run(kind, func(t *testing.T) {
			ffmpeg, err := exec.LookPath("ffmpeg")
			if err != nil {
				t.Fatal(err)
			}
			ffprobe, err := exec.LookPath("ffprobe")
			if err != nil {
				t.Fatal(err)
			}
			root, owner := t.TempDir(), NewOwner()
			directory := filepath.Join(root, "assets")
			for _, id := range []string{"clip-a", "clip-b"} {
				data, err := os.ReadFile("testdata/processing/" + id + ".mp4")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := owner.Publish(directory, bytes.NewReader(data), Record{"id": id, "filename": id + ".mp4", "mimeType": "video/mp4"}, 1); err != nil {
					t.Fatal(err)
				}
			}
			ready, gate, codec, count := filepath.Join(root, "ready"), filepath.Join(root, "release"), filepath.Join(root, "codec"), filepath.Join(root, "count")
			script := "#!/bin/sh\nprintf x >> '" + count + "'\nprintf ready > '" + ready + "'\nwhile [ ! -f '" + gate + "' ]; do sleep 0.01; done\nexec '" + ffmpeg + "' \"$@\"\n"
			if err := os.WriteFile(codec, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			t.Cleanup(func() { _ = os.WriteFile(gate, []byte("continue"), 0600) })
			q := Record{"op": kind, "id": "clip-a", "frame": "middle", "ids": []any{"clip-a", "clip-b"}, "includeAudio": false, "filename": "movie.mp4", "directory": directory, "owner": "user-1", "ffmpeg": codec, "ffprobe": ffprobe, "workspace": filepath.Join(os.TempDir(), "clara-media-"+filepath.Base(root))}
			type outcome struct {
				value any
				err   error
			}
			finished := make(chan outcome, 1)
			go func() { value, err := processContractMedia(ctx, owner, q); finished <- outcome{value, err} }()
			for {
				if _, err := os.Stat(ready); err == nil {
					break
				}
				select {
				case result := <-finished:
					t.Fatal("codec ended before controlled publication", result)
				case <-ctx.Done():
					t.Fatal("codec did not start")
				case <-time.After(time.Millisecond):
				}
			}
			if err := os.Remove(filepath.Join(directory, "clip-a.meta.json")); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(gate, []byte("continue"), 0600); err != nil {
				t.Fatal(err)
			}
			select {
			case result := <-finished:
				if result.err != nil {
					t.Fatal(result.err)
				}
				id := text(result.value)
				if kind == "stitch-videos" {
					id = text(object(result.value)["asset_id"])
				}
				row, err := owner.Run(Record{"op": "get", "directory": directory, "id": id})
				if err != nil || object(row) == nil {
					t.Fatal("produced output unavailable", row, err)
				}
			case <-ctx.Done():
				t.Fatal("produced output did not settle")
			}
			if _, err := os.Stat(filepath.Join(directory, "clip-a.mp4")); err != nil {
				t.Fatal("original bytes removed", err)
			}
			if value, err := owner.Run(Record{"op": "get", "directory": directory, "id": "clip-a"}); err != nil || object(value) != nil {
				t.Fatal("missing source metadata invented", value, err)
			}
			if raw, err := os.ReadFile(count); err != nil || string(raw) != "x" {
				t.Fatal("codec repeated", string(raw), err)
			}
		})
	}
}

func TestReusedSharedMovieKeepsItsActualOwnerWithoutEncoding(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatal(err)
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Fatal(err)
	}
	root, owner := t.TempDir(), NewOwner()
	shared, own := filepath.Join(root, "clara/assets"), filepath.Join(root, "user-1/assets")
	data, err := os.ReadFile("testdata/processing/clip-a.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := owner.Publish(shared, bytes.NewReader(data), Record{"id": "shared-clip", "filename": "shared.mp4", "mimeType": "video/mp4", "source": "tool", "provenance": Record{"tool": "generate_video"}}, 1); err != nil {
		t.Fatal(err)
	}
	q := Record{"op": "stitch-videos", "ids": []any{"shared-clip", "shared-clip"}, "includeAudio": false, "filename": "shared-movie.mp4", "directory": shared, "owner": "clara", "ffmpeg": ffmpeg, "ffprobe": ffprobe, "workspace": filepath.Join(os.TempDir(), "clara-media-"+filepath.Base(root))}
	result, err := processContractMedia(t.Context(), owner, q)
	if err != nil {
		t.Fatal(err)
	}
	id := object(result)["asset_id"]
	q["directory"], q["owner"], q["sharedDirectory"], q["sharedOwner"], q["ffmpeg"] = own, "user-1", shared, "clara", filepath.Join(root, "must-not-encode")
	cached, err := processContractMedia(t.Context(), owner, q)
	if err != nil || !reflect.DeepEqual(cached, result) {
		t.Fatal("shared movie re-encoded or changed identity", cached, err)
	}
	row, err := owner.Run(Record{"op": "get", "directory": shared, "id": id})
	if err != nil || object(row) == nil {
		t.Fatal("shared result unavailable", row, err)
	}
	if row, err := owner.Run(Record{"op": "get", "directory": own, "id": id}); err != nil || object(row) != nil {
		t.Fatal("shared result copied to requester", row, err)
	}
}
