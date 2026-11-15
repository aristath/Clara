package host

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	storage "github.com/aristath/go-storage"
)

type foreground struct {
	user, id         string
	ctx              context.Context
	cancel           context.CancelFunc
	done             chan struct{}
	started, stopped bool
	pid              int
	output           *Lease
}
type PlaybackResult struct {
	Metadata any `json:"metadata"`
}

type playbackUnavailable struct {
	message string
	status  int
}

func (e *playbackUnavailable) Error() string { return e.message }

func (r *Runtime) ReservePlayback(ctx context.Context, user, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.shuttingDown {
		return &playbackUnavailable{"Clara is shutting down", 503}
	}
	if r.playback != nil {
		return &playbackUnavailable{"Clara is already playing audio. Stop it before playing another clip.", 409}
	}
	root, cancel := context.WithCancel(r.ctx)
	r.playback = &foreground{user: user, id: id, ctx: root, cancel: cancel, done: make(chan struct{})}
	return nil
}
func (r *Runtime) PlaybackActive() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.playback != nil }
func (r *Runtime) beginPlayback(ctx context.Context, user, id string) (*foreground, func(), error) {
	r.mu.Lock()
	p := r.playback
	if p != nil && p.user == user && p.id == id && !p.started && (ctx.Err() != nil || p.ctx.Err() != nil) {
		p.cancel()
		r.playback = nil
		close(p.done)
		p = nil
	}
	if p == nil || p.user != user || p.id != id || p.started || p.ctx.Err() != nil {
		r.mu.Unlock()
		return nil, nil, errors.New("Playback stopped")
	}
	p.started = true
	r.mu.Unlock()
	stop := context.AfterFunc(ctx, p.cancel)
	return p, func() {
		stop()
		p.cancel()
		r.mu.Lock()
		if r.playback == p {
			r.playback = nil
		}
		if p.output != nil && p.output.release != nil {
			r.playbackOutputs[user+"\x00"+id] = p.output
		}
		close(p.done)
		r.mu.Unlock()
	}, nil
}
func (r *Runtime) ReleasePlayback(user, id string) error {
	r.mu.Lock()
	p := r.playback
	if p != nil && p.user == user && p.id == id {
		p.stopped = true
		p.cancel()
		if !p.started {
			r.playback = nil
			close(p.done)
		}
	} else {
		p = nil
	}
	r.mu.Unlock()
	if p != nil {
		<-p.done
	}
	r.mu.Lock()
	output := r.playbackOutputs[user+"\x00"+id]
	delete(r.playbackOutputs, user+"\x00"+id)
	r.mu.Unlock()
	if output != nil {
		return output.Release()
	}
	return nil
}
func (r *Runtime) StopPlayback(user string) {
	r.mu.Lock()
	p := r.playback
	if p != nil && p.user == user {
		p.stopped = true
		p.cancel()
		if !p.started {
			r.playback = nil
			close(p.done)
		}
	}
	r.mu.Unlock()
}
func (r *Runtime) ShutdownPlayback() {
	r.mu.Lock()
	r.shuttingDown = true
	p := r.playback
	if p != nil {
		p.stopped = true
		p.cancel()
		if !p.started {
			r.playback = nil
			close(p.done)
		}
	}
	r.mu.Unlock()
	if p != nil {
		<-p.done
	}
	r.mu.Lock()
	outputs := r.playbackOutputs
	r.playbackOutputs = map[string]*Lease{}
	r.mu.Unlock()
	for _, output := range outputs {
		if err := output.Release(); err != nil {
			fmt.Fprintln(os.Stderr, "Audio output cleanup needs repair:", err)
		}
	}
}

func (r *Runtime) PlayFile(ctx context.Context, user, id, path string, devices []string, volume float64) (*PlaybackResult, error) {
	p, finish, err := r.beginPlayback(ctx, user, id)
	if err != nil {
		return nil, err
	}
	defer finish()
	return r.play(p, path, devices, volume, nil)
}
func (r *Runtime) PlaySpeech(ctx context.Context, user, id string, input any, devices []string, volume float64) (*PlaybackResult, error) {
	p, finish, err := r.beginPlayback(ctx, user, id)
	if err != nil {
		return nil, err
	}
	defer finish()
	return r.play(p, "", devices, volume, input)
}
func (r *Runtime) play(p *foreground, path string, devices []string, volume float64, speech any) (result *PlaybackResult, failure error) {
	outputs, err := r.devices(p.ctx, false)
	if err != nil {
		return nil, &unavailableDevice{"Clara's audio outputs are unavailable. Check the host audio service and pactl installation.", err}
	}
	lease, err := r.acquireOutput(p.ctx, devices, outputs)
	if err != nil {
		return nil, err
	}
	result = &PlaybackResult{}
	r.mu.Lock()
	p.output = lease
	r.mu.Unlock()
	stream := speech != nil
	name := "paplay"
	timeout := 180 * time.Second
	args := []string{"--device=" + lease.ID, "--client-name=Clara", "--stream-name=Clara speech", "--property=clara.user.id=" + p.user, "--volume=" + strconv.FormatFloat(math.Floor(volume*65536+0.5), 'f', 0, 64), "--property=node.dont-fallback=true", "--property=node.dont-reconnect=true"}
	if stream {
		name = "pacat"
		timeout = 900 * time.Second
		args = append(args, "--playback", "--raw", "--format=s16le", "--rate=24000", "--channels=1", "--latency-msec=250")
	} else {
		args = append(args, path)
	}
	ctx, cancel := context.WithTimeout(p.ctx, timeout)
	defer cancel()
	cmd := r.command(ctx, name, args...)
	stdout, diagnostic := &cappedOutput{limit: 64 * 1024, cancel: cancel}, &cappedOutput{limit: 64 * 1024, cancel: cancel}
	cmd.Stdout = stdout
	cmd.Stderr = diagnostic
	var input io.WriteCloser
	if stream {
		input, err = cmd.StdinPipe()
		if err != nil {
			return result, err
		}
	}
	if err = cmd.Start(); err != nil {
		return result, err
	}
	r.mu.Lock()
	p.pid = cmd.Process.Pid
	r.mu.Unlock()
	if r.config.PlaybackStarted != nil {
		if err := r.config.PlaybackStarted(p.id); err != nil {
			cancel()
			_ = cmd.Wait()
			return result, err
		}
	}
	var pcm *pcmBuffer
	copied := make(chan error, 1)
	if stream {
		pcm = newPCMBuffer(ctx, func(ctx context.Context, emit func([]byte) error) (any, error) { return r.Speech(ctx, speech, emit) })
		defer pcm.Close()
		go func() {
			_, err := io.Copy(input, pcm)
			_ = input.Close()
			if err != nil {
				cancel()
			}
			copied <- err
		}()
	}
	err = cmd.Wait()
	cancel()
	var copyErr error
	if stream {
		copyErr = <-copied
		metadata, producerErr := pcm.Result()
		result.Metadata = metadata
		if copyErr == nil {
			copyErr = producerErr
		}
	}
	r.mu.Lock()
	stopped := p.stopped
	r.mu.Unlock()
	if stopped {
		return result, errors.New("Playback stopped")
	}
	if stdout.err != nil {
		return result, stdout.err
	}
	if diagnostic.err != nil {
		return result, diagnostic.err
	}
	if copyErr != nil {
		return result, copyErr
	}
	if err != nil {
		if p.ctx.Err() != nil {
			return result, p.ctx.Err()
		}
		if len(diagnostic.bytes) > 0 {
			return result, fmt.Errorf("Audio playback failed: %s", diagnostic.bytes)
		}
		return result, err
	}
	return result, nil
}

func (r *Runtime) SpeechVolume(ctx context.Context, volume float64) error {
	r.mu.Lock()
	p := r.playback
	pid := 0
	if p != nil {
		pid = p.pid
	}
	r.mu.Unlock()
	if pid == 0 {
		return nil
	}
	data, err := r.output(ctx, 5*time.Second, 1024*1024, "pactl", "--format=json", "list", "sink-inputs")
	if err != nil {
		return err
	}
	value, err := decode(data)
	if err != nil {
		return err
	}
	for _, row := range array(value) {
		stream := object(row)
		if stream == nil {
			continue
		}
		props := object(stream.Get("properties"))
		if props == nil || text(props.Get("application.process.id")) != strconv.Itoa(pid) {
			continue
		}
		r.mu.Lock()
		current := r.playback == p
		r.mu.Unlock()
		if !current {
			return nil
		}
		_, err = r.output(ctx, 5*time.Second, 1024*1024, "pactl", "set-sink-input-volume", text(stream.Get("index")), strconv.FormatFloat(math.Floor(volume*65536+0.5), 'f', 0, 64))
		if err != nil {
			return err
		}
	}
	return nil
}
func testTone() []byte {
	const rate = 24000
	data := append(transcription.PCMHeader(rate*2, rate), make([]byte, rate*2)...)
	for i := 0; i < rate; i++ {
		envelope := min(1, float64(i)/1200, float64(rate-i)/1200)
		value := math.Floor(3000*envelope*math.Sin(2*math.Pi*440*float64(i)/rate) + 0.5)
		binary.LittleEndian.PutUint16(data[44+i*2:], uint16(int16(value)))
	}
	return data
}
func (r *Runtime) TestOutput(ctx context.Context, user, id string, devices []string, volume float64) (*PlaybackResult, error) {
	p, finish, err := r.beginPlayback(ctx, user, id)
	if err != nil {
		return nil, err
	}
	defer finish()
	file, err := storage.CreateTemp(os.TempDir(), "clara-audio-test-*.wav")
	if err != nil {
		return nil, err
	}
	path := file.Name()
	defer storage.Remove(path)
	_, err = file.Write(testTone())
	closeErr := file.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	return r.play(p, path, devices, volume, nil)
}
