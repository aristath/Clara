package host

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	storage "github.com/aristath/go-storage"
)

type activeRecording struct {
	user, id  string
	cancel    context.CancelFunc
	completed bool
}
type capturedWork struct {
	path        string
	recognition *Recognition
	cancel      context.CancelFunc
}
type Captured struct {
	ID         string  `json:"id"`
	Path       string  `json:"path"`
	Device     string  `json:"device"`
	Microphone string  `json:"microphone"`
	DurationMS float64 `json:"durationMs"`
	Peak       float64 `json:"peak"`
}
type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

func captureFilename(config transcription.Config, user, id string) string {
	digest := sha256.Sum256([]byte(user + "\x00" + id))
	return filepath.Join(config.CacheDir, "captures", hex.EncodeToString(digest[:])+".wav")
}

func captureSize(config transcription.Config, seconds float64) (int64, error) {
	if config.CacheDir == "" {
		return 0, errors.New("cacheDir is required for microphone capture")
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 1 || math.Trunc(seconds) != seconds || seconds*32000 > float64(config.Limits.MaxAudioBytes) || seconds*32000 > float64(uint64(1)<<32-37) {
		return 0, errors.New("duration_seconds must be a positive integer within the configured audio byte limit")
	}
	return int64(seconds * 32000), nil
}

func (r *Runtime) Capture(ctx context.Context, user, id, device string, seconds float64, recognize bool, options map[string]any) (result *Captured, failure error) {
	config, err := transcription.ReadConfig(r.config.AudioConfigPath)
	if err != nil {
		return nil, err
	}
	expected, err := captureSize(config, seconds)
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	root, cancel := context.WithCancel(r.ctx)
	work := &activeRecording{user: user, id: id, cancel: cancel}
	r.mu.Lock()
	if r.recording != nil {
		r.mu.Unlock()
		cancel()
		return nil, errors.New("Clara is already recording. Stop the active recording first.")
	}
	r.recording = work
	r.mu.Unlock()
	forwardCancel := context.AfterFunc(ctx, func() {
		r.mu.Lock()
		complete := work.completed
		r.mu.Unlock()
		if !complete {
			cancel()
		}
	})
	defer func() {
		forwardCancel()
		r.mu.Lock()
		if result == nil && r.recording == work {
			r.recording = nil
		}
		r.mu.Unlock()
		if result == nil {
			cancel()
		}
	}()
	var recognition *Recognition
	if recognize {
		recognition = OpenRecognition(root, config, config.BaseURL, options, nil)
	}
	defer func() {
		if result == nil && recognition != nil {
			recognition.Cancel()
		}
	}()
	inputs, err := r.Inputs(root)
	if err != nil {
		return nil, err
	}
	var selected *Device
	for _, input := range inputs {
		if (device != "" && input.ID == device) || (device == "" && input.IsDefault) {
			copy := input
			selected = &copy
			break
		}
	}
	if selected == nil || !selected.Available {
		return nil, errors.New("The selected microphone is disconnected or unavailable. Choose another microphone in Settings.")
	}
	if selected.Muted != nil && *selected.Muted {
		return nil, errors.New("The selected microphone is muted. Unmute it before recording.")
	}
	if root.Err() != nil {
		return nil, errors.New("Microphone recording cancelled")
	}
	path := captureFilename(config, user, id)
	if exists, err := storage.Exists(path); err != nil {
		return nil, err
	} else if exists {
		return nil, errors.New("A completed recording with this identity already exists; retain it rather than recording again")
	}
	if err = storage.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	partial := path + ".partial"
	file, err := storage.OpenFile(partial, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		_ = file.Close()
		if !keep {
			_ = storage.Remove(partial)
		}
	}()
	if _, err = file.Write(transcription.PCMHeader(int(expected), 16000)); err != nil {
		return nil, err
	}
	meter := r.openInputMeter(user)
	defer meter.Close()
	captureCtx, stopCapture := context.WithTimeout(root, time.Duration(seconds*1000+5000)*time.Millisecond)
	defer stopCapture()
	cmd := r.command(captureCtx, "parec", "--device="+selected.ID, "--raw", "--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=80", "--process-time-msec=40", "--client-name=Clara", "--stream-name=Clara microphone", "--property=node.dont-fallback=true", "--property=node.dont-reconnect=true")
	var written int64
	peak := 0.0
	var pcmTail []byte
	var writeErr error
	cmd.Stdout = writerFunc(func(data []byte) (int, error) {
		n := len(data)
		if written == expected {
			return n, nil
		}
		part := data[:min(int64(len(data)), expected-written)]
		if _, err := file.Write(part); err != nil {
			writeErr = err
			stopCapture()
			return 0, err
		}
		peak = math.Max(peak, meter.Write(part))
		written += int64(len(part))
		if recognition != nil {
			pcmTail = append(pcmTail, part...)
			even := len(pcmTail) - len(pcmTail)%2
			for offset := 0; offset < even; offset += 32000 {
				recognition.Write(pcmTail[offset:min(offset+32000, even)])
			}
			pcmTail = append(pcmTail[:0], pcmTail[even:]...)
		}
		if written == expected {
			r.mu.Lock()
			work.completed = true
			r.mu.Unlock()
			stopCapture()
		}
		return n, nil
	})
	cmd.Stderr = io.Discard
	err = cmd.Run()
	if writeErr != nil {
		return nil, writeErr
	}
	if root.Err() != nil && written != expected {
		return nil, errors.New("Microphone recording cancelled")
	}
	if written != expected {
		if captureCtx.Err() != nil {
			return nil, errors.New("Microphone recording timed out")
		}
		if err != nil {
			return nil, fmt.Errorf("The microphone disconnected before recording finished: %w", err)
		}
		return nil, errors.New("The microphone disconnected before recording finished")
	}
	forwardCancel()
	r.mu.Lock()
	work.completed = true
	r.mu.Unlock()
	// Complete spoken audio cannot be reproduced. Keep it available to the media
	// owner even if the scratch file's final flush or rename needs repair.
	keep = true
	result = &Captured{ID: id, Path: partial, Device: selected.ID, Microphone: selected.Label, DurationMS: seconds * 1000, Peak: peak}
	retainFailure := func(cause error) (*Captured, error) {
		r.mu.Lock()
		r.captures[user+"\x00"+id] = &capturedWork{path: result.Path, recognition: recognition, cancel: cancel}
		r.mu.Unlock()
		return result, fmt.Errorf("Recording retained at %s; saving needs repair: %w", result.Path, cause)
	}
	if err = file.Sync(); err != nil {
		return retainFailure(err)
	}
	if err = file.Close(); err != nil {
		return retainFailure(err)
	}
	if err = storage.Rename(partial, path); err != nil {
		return retainFailure(err)
	}
	result.Path = path
	if err = storage.FlushDirectory(filepath.Dir(path), (*os.File).Sync); err != nil {
		return retainFailure(err)
	}
	r.mu.Lock()
	r.captures[user+"\x00"+id] = &capturedWork{path: path, recognition: recognition, cancel: cancel}
	r.mu.Unlock()
	return result, nil
}

func (r *Runtime) StopRecording(user string) {
	r.mu.Lock()
	active := r.recording
	stop := active != nil && active.user == user && !active.completed
	r.mu.Unlock()
	if stop {
		active.cancel()
	}
}

// Core calls this only after the existing media owner confirms the saved asset.
// Recognition can then finish without reserving the physical microphone.
func (r *Runtime) ConfirmCapture(user, id string) error {
	r.mu.Lock()
	work := r.captures[user+"\x00"+id]
	if active := r.recording; active != nil && active.user == user && active.id == id && active.completed {
		r.recording = nil
	}
	r.mu.Unlock()
	if work == nil {
		return nil
	}
	err := storage.Remove(work.path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
func (r *Runtime) CancelCapture(user, id string) {
	r.mu.Lock()
	work := r.captures[user+"\x00"+id]
	active := r.recording
	if active != nil && active.user == user && active.id == id && active.completed {
		r.recording = nil
	}
	r.mu.Unlock()
	if work != nil {
		work.cancel()
		if work.recognition != nil {
			work.recognition.Cancel()
		}
	}
	if active != nil && active.user == user && active.id == id {
		active.cancel()
	}
}
func (r *Runtime) RecordingActive() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.recording != nil }
func (r *Runtime) FinishRecognition(ctx context.Context, user, id string) (any, error) {
	r.mu.Lock()
	work := r.captures[user+"\x00"+id]
	r.mu.Unlock()
	if work == nil || work.recognition == nil {
		return nil, errors.New("Recording recognition is unavailable")
	}
	stop := context.AfterFunc(ctx, work.recognition.Cancel)
	defer stop()
	event, err := work.recognition.Finish()
	if err != nil {
		return nil, err
	}
	return streamTranscript(event), nil
}
func (r *Runtime) DiscardCapture(user, id string) error {
	r.mu.Lock()
	if active := r.recording; active != nil && active.user == user && active.id == id {
		if !active.completed {
			r.mu.Unlock()
			return errors.New("Recording is still in progress")
		}
		r.recording = nil
	}
	work := r.captures[user+"\x00"+id]
	if work != nil {
		delete(r.captures, user+"\x00"+id)
	}
	r.mu.Unlock()
	var path string
	if work != nil {
		work.cancel()
		if work.recognition != nil {
			work.recognition.Cancel()
		}
		path = work.path
	} else {
		config, err := transcription.ReadConfig(r.config.AudioConfigPath)
		if err != nil {
			return err
		}
		if config.CacheDir == "" {
			return errors.New("cacheDir is required for microphone capture")
		}
		path = captureFilename(config, user, id)
	}
	for _, candidate := range []string{path, path + ".partial"} {
		if err := storage.Remove(candidate); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

// RecoverCapture inspects only this request's retained WAV after a bridge loss.
// It never opens a microphone or repeats recognition. Incomplete bytes remain
// available for repair and cannot be mistaken for a completed recording.
func (r *Runtime) RecoverCapture(ctx context.Context, user, id, device string, seconds float64) (*Captured, error) {
	if err := r.claimHost(ctx); err != nil {
		return nil, err
	}
	config, err := transcription.ReadConfig(r.config.AudioConfigPath)
	if err != nil {
		return nil, err
	}
	expected, err := captureSize(config, seconds)
	if err != nil {
		return nil, err
	}
	path := captureFilename(config, user, id)
	directory, err := storage.CanonicalPath(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	path = filepath.Join(directory, filepath.Base(path))
	file, err := storage.OpenRegularFile(path)
	if os.IsNotExist(err) {
		path += ".partial"
		file, err = storage.OpenRegularFile(path)
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	header := make([]byte, 44)
	if _, err = io.ReadFull(file, header); err != nil {
		return nil, err
	}
	if info.Size() != expected+44 || !bytes.Equal(header, transcription.PCMHeader(int(expected), 16000)) {
		return nil, fmt.Errorf("Interrupted recording retained at %s is incomplete; it was not replayed", path)
	}
	data := make([]byte, 32768)
	peak := 0.0
	var read int64
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		n, err := io.ReadFull(file, data)
		read += int64(n)
		for i := 0; i+1 < n; i += 2 {
			peak = math.Max(peak, math.Abs(float64(int16(binary.LittleEndian.Uint16(data[i:]))))/32768)
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	if read != expected {
		return nil, errors.New("Retained recording changed while being recovered")
	}
	label := device
	if label == "" {
		label = "Microphone"
	}
	root, cancel := context.WithCancel(r.ctx)
	if root.Err() != nil {
		cancel()
		return nil, root.Err()
	}
	r.mu.Lock()
	r.captures[user+"\x00"+id] = &capturedWork{path: path, cancel: cancel}
	if r.recording == nil {
		r.recording = &activeRecording{user: user, id: id, cancel: cancel, completed: true}
	}
	r.mu.Unlock()
	return &Captured{ID: id, Path: path, Device: device, Microphone: label, DurationMS: seconds * 1000, Peak: peak}, nil
}

// A capture is retained until the existing media owner confirms publication.
// Dropping a native worker never authorizes replaying capture or deleting its result.
func (r *Runtime) closeCaptures() {
	r.mu.Lock()
	active := r.recording
	works := r.captures
	r.captures = map[string]*capturedWork{}
	r.mu.Unlock()
	if active != nil {
		active.cancel()
	}
	for _, work := range works {
		work.cancel()
		if work.recognition != nil {
			work.recognition.Cancel()
		}
	}
}
