package sounds

import (
	"bytes"
	"context"
	cryptorand "crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	randv2 "math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

const sampleRate = 48000
const maxSamples = sampleRate * 180
const durationError = "A sound performance can last up to three minutes. Use Repeat for continuous playback."

func (s *store) catalog(q *j.Object) *j.Object {
	if q.Has("catalog") {
		if c := obj(q.Get("catalog")); c != nil {
			return c
		}
		fail(400, "Invalid sound catalog")
	}
	return s.load()
}
func (s *store) renderPlan(q *j.Object) *j.Object {
	catalog := s.catalog(q)
	newResolver(catalog, q.Get("includeDisabled") == true).validate(str(q.Get("sequence")))
	// Freeze both the vocabulary and the draw stream before accepting preparation.
	// The compressed plan remains small even when nested presets repeat heavily.
	s.inventory()
	s.stored()
	inventory := []any{}
	for _, value := range s.files {
		inventory = append(inventory, j.New("id", obj(value).Get("id")))
	}
	seed := make([]byte, 32)
	_, err := cryptorand.Read(seed)
	must(err)
	result := j.New("sequence", q.Get("sequence"), "catalog", j.Clone(catalog), "includeDisabled", q.Get("includeDisabled") == true, "seed", base64.StdEncoding.EncodeToString(seed), "inventory", inventory, "state", s.State.value(), "library", j.New("path", s.library.Path, "id", s.library.ID))
	if q.Has("choices") {
		result.Set("choices", j.Clone(q.Get("choices")))
	}
	if q.Has("performanceId") {
		id := str(q.Get("performanceId"))
		if !performancePattern.MatchString(id) {
			fail(400, "Invalid sound performance identity")
		}
		root, err := storage.CanonicalPath(os.TempDir())
		must(err)
		identity, err := storage.SnapshotDirectory(root)
		must(err)
		result.Set("performanceId", id)
		result.Set("temporary", j.New("path", identity.Path, "id", identity.ID))
	}
	return result
}
func planChooser(plan *j.Object) chooser {
	if plan.Has("choices") {
		return requestChoice(plan)
	}
	seed, err := base64.StdEncoding.DecodeString(str(plan.Get("seed")))
	if err != nil || len(seed) != 32 {
		fail(400, "Invalid prepared sound randomness")
	}
	var key [32]byte
	copy(key[:], seed)
	random := randv2.New(randv2.NewChaCha8(key))
	return func(count int, _ string) int { return random.IntN(count) }
}

type boundedBuffer struct {
	bytes.Buffer
	limit    int
	exceeded bool
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if len(p) > b.limit-b.Len() {
		b.exceeded = true
		return 0, fmt.Errorf("Decoded recording exceeds the foreground playback window")
	}
	return b.Buffer.Write(p)
}

type diagnostic struct{ bytes.Buffer }

func (b *diagnostic) Write(p []byte) (int, error) {
	n := len(p)
	if b.Len() < 65536 {
		if len(p) > 65536-b.Len() {
			p = p[:65536-b.Len()]
		}
		_, _ = b.Buffer.Write(p)
	}
	return n, nil
}
func decodeAudio(ctx context.Context, data []byte) ([]byte, error) {
	command := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", "pipe:0", "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:1")
	// The decoder cannot outlive a killed native worker.
	command.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	output := &boundedBuffer{limit: maxSamples * 2}
	stderr := &diagnostic{}
	command.Stdin = bytes.NewReader(data)
	command.Stdout = output
	command.Stderr = stderr
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if output.exceeded {
			return nil, fmt.Errorf("%s", durationError)
		}
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return nil, fmt.Errorf("Sound decoding failed: %s", message)
	}
	if output.Len() == 0 || output.Len()%2 != 0 {
		return nil, fmt.Errorf("Invalid recording")
	}
	return output.Bytes(), nil
}
func (s *store) renderAudio(ctx context.Context, plan *j.Object) ([]byte, *j.Object) {
	if plan == nil {
		fail(400, "A prepared sound performance is required")
	}
	s.restoreState(plan.Get("state"))
	library := obj(plan.Get("library"))
	expected := &storage.DirectoryIdentity{Path: str(library.Get("path")), ID: str(library.Get("id"))}
	must(expected.Check())
	current, err := storage.CanonicalPath(s.Root)
	must(err)
	if current != expected.Path {
		must(fmt.Errorf("Sound recording library target changed; restore it before retrying"))
	}
	s.library = expected
	s.files = arr(plan.Get("inventory"))
	if s.files == nil {
		fail(400, "Prepared sound inventory is required")
	}
	validation := newResolver(obj(plan.Get("catalog")), plan.Get("includeDisabled") == true)
	resolved := validation.validate(str(plan.Get("sequence")))
	choose := planChooser(plan)
	chunks := []byte{}
	steps := []any{}
	decoded := map[string][]byte{}
	samples := 0
	timelineBytes := 0
	validation.walk(resolved, false, choose, map[string]string{}, func(step *j.Object) {
		must(ctx.Err())
		var pcm []byte
		if step.Get("type") == "pause" {
			milliseconds, ok := step.Get("milliseconds").(float64)
			if !ok || !safeInteger(milliseconds) || milliseconds < 0 {
				fail(400, "Invalid prepared sound pause")
			}
			count := milliseconds * sampleRate / 1000
			if count > float64(maxSamples-samples) {
				fail(400, durationError)
			}
			n := int(count + 0.5)
			pcm = make([]byte, n*2)
		} else if step.Get("type") == "sound" {
			id := str(obj(step.Get("recording")).Get("id"))
			var ok bool
			pcm, ok = decoded[id]
			if !ok {
				path := s.recordingPath(id)
				data, err := storage.ReadRegularFile(path)
				must(err)
				pcm, err = decodeAudio(ctx, data)
				if err != nil && ctx.Err() == nil {
					fail(400, "%s", err.Error())
				}
				must(err)
				decoded[id] = pcm
			}
			if samples+len(pcm)/2 > maxSamples {
				fail(400, durationError)
			}
		} else {
			fail(400, "Invalid prepared sound step")
		}
		start := float64(samples) / sampleRate
		samples += len(pcm) / 2
		n := step.Get("name")
		if step.Get("type") == "pause" {
			n = "pause-" + j.String(step.Get("milliseconds")) + "ms"
		}
		timeline := j.New("type", step.Get("type"), "name", n, "startSeconds", start, "endSeconds", float64(samples)/sampleRate)
		if step.Get("type") == "sound" {
			timeline.Set("recordingId", obj(step.Get("recording")).Get("id"))
		}
		// Timeline metadata can grow independently of PCM (for example, zero pauses).
		// Reuse the existing foreground buffer budget rather than risk an OOM.
		timelineBytes += len(j.Encode(timeline))
		if timelineBytes > maxSamples*2 {
			fail(400, "Sound timeline exceeds the preparation memory budget; simplify the sequence.")
		}
		steps = append(steps, timeline)
		chunks = append(chunks, pcm...)
	})
	header := make([]byte, 44)
	copy(header, "RIFF")
	binary.LittleEndian.PutUint32(header[4:], uint32(36+len(chunks)))
	copy(header[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(header[16:], 16)
	binary.LittleEndian.PutUint16(header[20:], 1)
	binary.LittleEndian.PutUint16(header[22:], 1)
	binary.LittleEndian.PutUint32(header[24:], sampleRate)
	binary.LittleEndian.PutUint32(header[28:], sampleRate*2)
	binary.LittleEndian.PutUint16(header[32:], 2)
	binary.LittleEndian.PutUint16(header[34:], 16)
	copy(header[36:], "data")
	binary.LittleEndian.PutUint32(header[40:], uint32(len(chunks)))
	return append(header, chunks...), j.New("durationSeconds", float64(samples)/sampleRate, "steps", steps)
}
func (s *store) loopPlan(q *j.Object) *j.Object {
	key := str(q.Get("name"))
	catalog := s.catalog(q)
	var selected *j.Object
	for _, v := range arr(catalog.Get("presets")) {
		p := obj(v)
		if p.Get("name") == key && truth(p.Get("loop")) && (q.Get("includeDisabled") == true || truth(p.Get("enabled"))) {
			selected = p
			break
		}
	}
	if selected == nil {
		fail(400, "Looping sound preset is unavailable: %s", key)
	}
	validation := newResolver(catalog, q.Get("includeDisabled") == true)
	validation.validate(key)
	presets, recordings := j.New(), j.New()
	var visit func(string)
	visit = func(key string) {
		if presets.Has(key) || recordings.Has(key) {
			return
		}
		var preset *j.Object
		for _, v := range arr(catalog.Get("presets")) {
			p := obj(v)
			if p.Get("name") == key {
				preset = p
				break
			}
		}
		if preset != nil {
			steps := validation.parse(str(preset.Get("sequence")))
			presets.Set(key, steps)
			for _, v := range steps {
				step := obj(v)
				if step.Get("type") == "sound" {
					visit(str(step.Get("name")))
				} else if step.Get("type") == "oneOf" {
					for _, name := range arr(step.Get("names")) {
						visit(str(name))
					}
				}
			}
		} else {
			paths := []any{}
			for _, v := range arr(catalog.Get("recordings")) {
				r := obj(v)
				if r.Get("name") == key {
					paths = append(paths, s.recordingPath(str(r.Get("id"))))
				}
			}
			recordings.Set(key, paths)
		}
	}
	s.inventory()
	s.stored()
	visit(key)
	manifest := j.Encode(j.New("version", 1, "name", key, "presets", presets, "recordings", recordings))
	path := filepath.Join(s.User, "sound-cache", digest(manifest)+".loop.json")
	description := selected.Get("description")
	if !truth(description) {
		description = key
	}
	result := j.New("path", path, "sequence", true, "preset", j.New("filename", "sfx:"+key, "displayName", key, "description", description))
	directory := filepath.Dir(path)
	must(storage.MkdirAllDurable(directory, 0700, (*os.File).Sync))
	identity, err := storage.SnapshotDirectory(directory)
	must(err)
	return j.New("path", path, "after", string(manifest)+"\n", "state", s.State.value(), "result", result, "directory", j.New("path", identity.Path, "id", identity.ID), "library", j.New("path", s.library.Path, "id", s.library.ID))
}

var savedAudioPattern = regexp.MustCompile(`^[a-z0-9-]{1,100}\.wav$`)

func (s *store) savedAudio(filename string) *j.Object {
	if s.User == "" {
		fail(400, "Sound profile directory is required")
	}
	if !savedAudioPattern.MatchString(filename) {
		fail(400, "Select a looping sound preset")
	}
	path := filepath.Join(s.User, "breathing-presets", filename)
	info, err := storage.Lstat(path)
	must(err)
	if !info.Mode().IsRegular() {
		fail(400, "Saved breathing audio is unavailable")
	}
	return j.New("path", path, "preset", j.New("filename", filename, "description", filename))
}

func (s *store) render(ctx context.Context, plan *j.Object) *j.Object {
	audio, result := s.renderAudio(ctx, plan)
	result.Set("audioBase64", base64.StdEncoding.EncodeToString(audio))
	return result
}

var performancePattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func performancePath(plan *j.Object) string {
	id := str(plan.Get("performanceId"))
	if !performancePattern.MatchString(id) {
		fail(400, "Invalid sound performance identity")
	}
	temporary := obj(plan.Get("temporary"))
	identity := &storage.DirectoryIdentity{Path: str(temporary.Get("path")), ID: str(temporary.Get("id"))}
	must(identity.Check())
	current, err := storage.CanonicalPath(os.TempDir())
	must(err)
	if current != identity.Path {
		fail(409, "Temporary sound storage changed")
	}
	return filepath.Join(identity.Path, "clara-sfx-"+id+".wav")
}
func (s *store) renderFile(ctx context.Context, plan *j.Object) (result *j.Object, published bool, err error) {
	defer func() {
		if p := recover(); p != nil {
			switch e := p.(type) {
			case domainError:
				err = e
			case ioFailure:
				err = e.error
			default:
				panic(p)
			}
		}
	}()
	path := performancePath(plan)
	audio, value := s.renderAudio(ctx, plan)
	result = value
	result.Set("path", path)
	must(ctx.Err())
	data, err := storage.ReadRegularFile(path)
	if err == nil {
		if !bytes.Equal(data, audio) {
			fail(409, "Sound performance file changed; preparation stopped")
		}
		return result, true, storage.ConfirmPublication(path)
	}
	if !os.IsNotExist(err) {
		return nil, false, err
	}
	published, err = s.create(path, audio, 0600)
	return result, published, err
}

func discardPerformance(plan *j.Object) {
	path := performancePath(plan)
	info, err := storage.Lstat(path)
	if os.IsNotExist(err) {
		must(storage.ConfirmPublication(path))
		return
	}
	must(err)
	if !info.Mode().IsRegular() {
		fail(409, "Sound performance path changed; it was preserved")
	}
	must(storage.RemoveRegular(path, storage.Unlink, (*os.File).Sync))
}
