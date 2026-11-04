// Package transcription converts saved audio and transcribes it through a resident ASR service.
package transcription

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const sampleRate = 16000
const bytesPerSecond = sampleRate * 2

type Limits struct {
	MaxAudioBytes          int64 `json:"maxAudioBytes"`
	MaxResponseBytes       int64 `json:"maxResponseBytes"`
	MaxRequestBytes        int64 `json:"maxRequestBytes"`
	MaxDiagnosticBytes     int   `json:"maxDiagnosticBytes"`
	MetadataTimeoutSeconds int   `json:"metadataTimeoutSeconds"`
	ProbeTimeoutSeconds    int   `json:"probeTimeoutSeconds"`
	MaxPendingAudioBytes   int64 `json:"maxPendingAudioBytes"`
}

func (limits Limits) validate() error {
	// The WAV header uses 32-bit byte counts.
	if limits.MaxAudioBytes <= 0 || limits.MaxAudioBytes > (1<<32)-37 || limits.MaxResponseBytes <= 0 || limits.MaxRequestBytes <= 0 || limits.MaxDiagnosticBytes <= 0 || limits.MetadataTimeoutSeconds <= 0 || limits.ProbeTimeoutSeconds <= 0 {
		return fmt.Errorf("audio limits must be positive and maxAudioBytes must fit the WAV format")
	}
	return nil
}

type Config struct {
	Limits            Limits   `json:"limits"`
	BaseURL           string   `json:"baseURL"`
	Model             string   `json:"model"`
	CacheDir          string   `json:"cacheDir"`
	FFmpeg            string   `json:"ffmpeg"`
	FFprobe           string   `json:"ffprobe"`
	StreamingBaseURLs []string `json:"streamingBaseURLs"`
}

// ReadConfig normalizes the shared file and resolves paths without requiring
// executables or cache fields that a metadata/stream-only consumer never uses.
func ReadConfig(path string) (Config, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return Config{}, err
	}
	data, err := storage.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var fields map[string]any
	if err = j.Unmarshal(data, &fields); err != nil {
		return Config{}, err
	}
	if limits, ok := fields["limits"].(map[string]any); ok {
		fields["limits"] = j.NumberFields(limits, "maxAudioBytes", "maxResponseBytes", "maxRequestBytes", "maxDiagnosticBytes", "metadataTimeoutSeconds", "probeTimeoutSeconds", "maxPendingAudioBytes")
	}
	data, err = json.Marshal(fields)
	if err != nil {
		return Config{}, err
	}
	var config Config
	if err := json.Unmarshal(data, &config); err != nil {
		return config, err
	}
	if config.CacheDir != "" && !filepath.IsAbs(config.CacheDir) {
		config.CacheDir = filepath.Join(filepath.Dir(path), config.CacheDir)
	}
	return config, nil
}

// LoadConfig checks the complete saved-file transcription configuration.
func LoadConfig(path string) (Config, error) {
	config, err := ReadConfig(path)
	if err != nil {
		return config, err
	}
	if config.CacheDir == "" {
		return config, fmt.Errorf("cacheDir is required")
	}
	if config.BaseURL == "" || config.Model == "" || !filepath.IsAbs(config.FFmpeg) || !filepath.IsAbs(config.FFprobe) {
		return config, fmt.Errorf("audio config requires baseURL, model and absolute executable paths")
	}
	return config, config.Limits.validate()
}

type Options struct {
	Language     string `json:"language,omitempty"`
	Context      string `json:"context"`
	MaxNewTokens int    `json:"max_new_tokens"`
}
type Segment struct {
	StartMS int64  `json:"startMs"`
	EndMS   int64  `json:"endMs"`
	Text    string `json:"text"`
}
type Transcript struct {
	Text       string    `json:"transcript"`
	Language   *string   `json:"language"`
	DurationMS int64     `json:"durationMs"`
	Model      string    `json:"transcriptionModel"`
	Status     string    `json:"transcriptionStatus"`
	Segments   []Segment `json:"segments"`
}

// Transcribe snapshots the input, checks its content cache, then sends the decoded
// audio in one request. Authorization and job scheduling belong to the caller.
func Transcribe(ctx context.Context, config Config, path string, options Options) (Transcript, error) {
	if err := ctx.Err(); err != nil {
		return Transcript{}, err
	}
	if config.BaseURL == "" || config.Model == "" || config.CacheDir == "" {
		return Transcript{}, fmt.Errorf("ASR endpoint, model and cache directory are required")
	}
	if err := config.Limits.validate(); err != nil {
		return Transcript{}, err
	}
	if err := storage.MkdirAll(config.CacheDir, 0700); err != nil {
		return Transcript{}, err
	}
	work, err := storage.MkdirTemp(config.CacheDir, ".work-")
	if err != nil {
		return Transcript{}, err
	}
	defer storage.RemoveAll(work)
	source := filepath.Join(work, "source")
	digest, err := snapshot(ctx, path, source, config.Limits.MaxAudioBytes)
	if err != nil {
		return Transcript{}, err
	}
	transport := &http.Transport{}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	var metadata struct {
		Model  string `json:"model"`
		OK     bool   `json:"ok"`
		Models struct {
			Repo     string `json:"repo"`
			Revision string `json:"revision"`
		} `json:"models"`
		Defaults  Options  `json:"defaults"`
		Languages []string `json:"languages"`
	}
	metadataCtx, cancelMetadata := context.WithTimeout(ctx, time.Duration(config.Limits.MetadataTimeoutSeconds)*time.Second)
	err = request(metadataCtx, client, config.BaseURL, nil, &metadata, config.Limits.MaxResponseBytes)
	cancelMetadata()
	if err != nil {
		return Transcript{}, err
	}
	if !metadata.OK || metadata.Model == "" || metadata.Models.Revision == "" {
		return Transcript{}, fmt.Errorf("ASR metadata is incomplete or unavailable")
	}
	if metadata.Models.Repo != config.Model {
		return Transcript{}, fmt.Errorf("configured model %s is not loaded; restart ASR", config.Model)
	}
	options.Language = strings.ToLower(strings.TrimSpace(options.Language))
	if options.Language == "auto" {
		options.Language = ""
	}
	if options.MaxNewTokens == 0 {
		options.MaxNewTokens = metadata.Defaults.MaxNewTokens
	}
	if options.MaxNewTokens < 1 {
		return Transcript{}, fmt.Errorf("invalid recognition options")
	}
	identity, err := json.Marshal([]any{"pcm16k", digest, config.BaseURL, metadata.Model, metadata.Models.Revision, metadata.Languages, options})
	if err != nil {
		return Transcript{}, err
	}
	key := sha256.Sum256(identity)
	cache := filepath.Join(config.CacheDir, hex.EncodeToString(key[:])+".json")
	if file, err := storage.Open(cache); err == nil {
		var cached Transcript
		err = json.NewDecoder(io.LimitReader(file, config.Limits.MaxResponseBytes)).Decode(&cached)
		file.Close()
		if err == nil && validate(cached, metadata.Model, pcmDurationMS(int(config.Limits.MaxAudioBytes))) == nil {
			return cached, ctx.Err()
		}
	}
	if err := probe(ctx, config.FFprobe, source, time.Duration(config.Limits.ProbeTimeoutSeconds)*time.Second); err != nil {
		return Transcript{}, err
	}
	decoderCtx, cancelDecoder := context.WithCancel(ctx)
	defer cancelDecoder()
	command := exec.CommandContext(decoderCtx, config.FFmpeg, "-nostdin", "-v", "error", "-i", source,
		"-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1")
	diagnostic := &processLog{limit: config.Limits.MaxDiagnosticBytes}
	command.Stderr = diagnostic
	command.WaitDelay = time.Second
	output, err := command.StdoutPipe()
	if err != nil {
		return Transcript{}, err
	}
	if err := command.Start(); err != nil {
		output.Close()
		return Transcript{}, fmt.Errorf("start FFmpeg: %w", err)
	}
	defer func() {
		cancelDecoder()
		output.Close()
		if command.ProcessState == nil {
			command.Wait()
		}
	}()
	pcm, err := storage.OpenFile(filepath.Join(work, "audio.pcm"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return Transcript{}, err
	}
	defer pcm.Close()
	n, err := io.Copy(pcm, contextReader{ctx, io.LimitReader(output, config.Limits.MaxAudioBytes+1)})
	if err != nil {
		return Transcript{}, err
	}
	if err := ctx.Err(); err != nil {
		return Transcript{}, err
	}
	duration := pcmDurationMS(int(n))
	if n%2 != 0 || duration == 0 || n > config.Limits.MaxAudioBytes {
		return Transcript{}, fmt.Errorf("decoded audio exceeds configured byte limit or has invalid PCM")
	}
	if err := command.Wait(); err != nil {
		if ctx.Err() != nil {
			return Transcript{}, ctx.Err()
		}
		return Transcript{}, fmt.Errorf("FFmpeg: %s: %w", diagnostic.data, err)
	}
	if _, err := pcm.Seek(0, io.SeekStart); err != nil {
		return Transcript{}, err
	}
	optionsJSON, err := json.Marshal(options)
	if err != nil {
		return Transcript{}, err
	}
	// Stream base64 from disk, keeping the whole file under one ASR reservation.
	body, writer := io.Pipe()
	written := make(chan error, 1)
	go func() {
		_, err := io.WriteString(writer, `{"audio":"`)
		if err == nil {
			encoder := base64.NewEncoder(base64.StdEncoding, writer)
			_, err = io.Copy(encoder, io.MultiReader(bytes.NewReader(PCMHeader(int(n), sampleRate)), pcm))
			closeErr := encoder.Close()
			if err == nil {
				err = closeErr
			}
		}
		if err == nil {
			_, err = writer.Write(append([]byte(`",`), optionsJSON[1:]...))
		}
		writer.CloseWithError(err)
		written <- err
	}()
	var result Transcript
	err = request(ctx, client, config.BaseURL, body, &result, config.Limits.MaxResponseBytes)
	body.Close()
	writeErr := <-written
	if err != nil {
		return Transcript{}, err
	}
	if writeErr != nil {
		return Transcript{}, fmt.Errorf("encode audio request: %w", writeErr)
	}
	if err := validate(result, metadata.Model, duration); err != nil {
		return Transcript{}, err
	}
	if result.DurationMS != duration {
		return Transcript{}, fmt.Errorf("ASR duration differs from submitted audio")
	}
	if err := ctx.Err(); err != nil {
		return Transcript{}, err
	}
	if err := save(cache, result); err != nil {
		return Transcript{}, err
	}
	return result, nil
}

func request(ctx context.Context, client *http.Client, endpoint string, body io.Reader, result any, maxBytes int64) error {
	method, path := http.MethodGet, "/v1/asr"
	if body != nil {
		method, path = http.MethodPost, "/v1/audio/transcriptions"
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(endpoint, "/")+path, body)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	response, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("ASR request: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode == 409 {
		return fmt.Errorf("ASR is busy")
	}
	if response.StatusCode != 200 {
		return fmt.Errorf("ASR returned %s", response.Status)
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), "application/json") {
		return fmt.Errorf("ASR returned non-JSON content")
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxBytes+1))
	if err != nil {
		return err
	}
	if int64(len(raw)) > maxBytes {
		return fmt.Errorf("ASR response exceeds configured byte limit")
	}
	return json.Unmarshal(raw, result)
}

func validate(result Transcript, model string, duration int64) error {
	complete := strings.TrimSpace(result.Text) != ""
	if result.Model != model || result.DurationMS <= 0 || result.DurationMS > duration || result.Segments == nil ||
		(result.Status != "complete" && result.Status != "no_speech") || (result.Status == "complete") != complete || complete != (len(result.Segments) > 0) {
		return fmt.Errorf("invalid ASR transcript")
	}
	var end int64
	for _, segment := range result.Segments {
		if segment.StartMS < end || segment.EndMS <= segment.StartMS || segment.EndMS > result.DurationMS || strings.TrimSpace(segment.Text) == "" {
			return fmt.Errorf("invalid ASR segment")
		}
		end = segment.EndMS
	}
	return nil
}

func probe(ctx context.Context, executable, path string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	command := exec.CommandContext(ctx, executable, "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "json", path)
	output, err := command.Output()
	if err != nil {
		return fmt.Errorf("probe audio: %w", err)
	}
	var metadata struct {
		Streams []struct {
			Type string `json:"codec_type"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(output, &metadata); err != nil {
		return err
	}
	if len(metadata.Streams) != 1 || metadata.Streams[0].Type != "audio" {
		return fmt.Errorf("invalid audio stream")
	}
	return nil
}

type contextReader struct {
	context.Context
	io.Reader
}

func (r contextReader) Read(buffer []byte) (int, error) {
	if err := r.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(buffer)
}

func snapshot(ctx context.Context, path, destination string, maxBytes int64) (string, error) {
	input, err := storage.Open(path)
	if err != nil {
		return "", err
	}
	defer input.Close()
	before, err := input.Stat()
	if err != nil {
		return "", err
	}
	if !before.Mode().IsRegular() || before.Size() <= 0 || before.Size() > maxBytes {
		return "", fmt.Errorf("audio must be a nonempty regular file within the configured byte limit")
	}
	output, err := storage.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", err
	}
	defer output.Close()
	digest := sha256.New()
	n, err := io.Copy(io.MultiWriter(output, digest), contextReader{ctx, io.LimitReader(input, maxBytes+1)})
	if err != nil {
		return "", err
	}
	after, err := input.Stat()
	if err != nil {
		return "", err
	}
	if n != before.Size() || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
		return "", fmt.Errorf("audio changed while being copied")
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func save(path string, result Transcript) error {
	data, err := json.Marshal(result)
	if err != nil {
		return err
	}
	_, err = storage.ReplaceFile(path, append(data, '\n'), 0600)
	return err
}

type processLog struct {
	data  []byte
	limit int
}

func (log *processLog) Write(data []byte) (int, error) {
	n := len(data)
	log.data = append(log.data, data[:min(n, log.limit-len(log.data))]...)
	return n, nil
}
func pcmDurationMS(bytes int) int64 {
	return int64(math.RoundToEven(float64(bytes/2) / sampleRate * 1000))
}

// PCMHeader describes mono signed 16-bit little-endian audio.
func PCMHeader(pcmBytes, rate int) []byte {
	data := make([]byte, 44)
	copy(data, "RIFF")
	binary.LittleEndian.PutUint32(data[4:], uint32(36+pcmBytes))
	copy(data[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(data[16:], 16)
	binary.LittleEndian.PutUint16(data[20:], 1)
	binary.LittleEndian.PutUint16(data[22:], 1)
	binary.LittleEndian.PutUint32(data[24:], uint32(rate))
	binary.LittleEndian.PutUint32(data[28:], uint32(rate*2))
	binary.LittleEndian.PutUint16(data[32:], 2)
	binary.LittleEndian.PutUint16(data[34:], 16)
	copy(data[36:], "data")
	binary.LittleEndian.PutUint32(data[40:], uint32(pcmBytes))
	return data
}
