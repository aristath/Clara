# Audio

This Go module owns saved-file transcription and the audio application's host
runtime. Filesystem operations use the shared storage package. The consuming
application (the audio app) owns authorization, chat focus and command
submission, asset publication, and application choices such as the default
breathing preset. These libraries remain authoritative here; the audio app
vendors them with its `scripts/update-vendor.sh`.

`Transcribe(ctx, Config, path, Options)` snapshots and hashes saved audio, decodes mono 16 kHz PCM through FFmpeg, and submits it to the configured resident ASR service. Complete results are cached by source, model, revision and options. Fresh and cached results include language, model, duration, status and segments. The caller can cancel inference.

The `host` package owns device discovery, selected-output routing, microphone capture, foreground playback, meters, listening lanes, live ASR and TTS transport, and breathing process control. The CPU wake detector and sample breathing DSP remain private child processes. Inference remains in the configured resident services.

The audio application's execution process embeds `host.Server`; there is no
audio worker CLI or Node audio supervisor. The application owns authenticated
audio routes, focus, listener reconciliation and speech tools. Browser PCM/Opus
and phone PCM stream directly from the native owner. Speech generation is
submitted once; a disconnected player never causes automatic replay.

Recipe-based clone references use `speech-reference-wav`: the same native speech stream is bounded to 30 seconds and encoded with the existing mono 24 kHz WAV header. PCM stays in the audio owner; only the completed reference crosses the application boundary. An incomplete, oversized or failed stream is not returned as a usable reference and is never automatically regenerated.

Explicit recordings are written incrementally to private WAV scratch files. The
application publishes them through its media owner with a stable identity before
confirming cleanup. Publication repair preserves completed bytes without another
recording, including after application replacement. Partial files cannot be
reported as completed recordings. Automatic chat listening keeps PCM in memory
and retains final text, microphone alternatives and the original target until the
application acknowledges canonical submission or rejects a stale target.
Unavailable authorization/storage leaves delivery pending. Full-owner handoff
drains accepted recognition before stopping capture; application-only replacement
detaches.

A shared advisory lock prevents replacement workers from overlapping physical resources. Cancellation and shutdown reap process groups before releasing ownership. Device loss remains scoped to the affected microphone or stream.

Build and check from this module's directory (the audio app builds its vendored
copy with `go build -mod=vendor … ./cmd/audio-app` and checks it with
`go test -mod=vendor -race ./...`):

```sh
go build ./...
go test -race ./...
```

Recognition settings live in [`data/audio.json`](../../data/audio.json): model, service endpoints, cache directory, executable paths and resource safeguards. Cache paths resolve relative to that file. `LoadConfig` validates saved-file transcription requirements; `ReadConfig` normalizes the same file for consumers that need only part of it. Models and paths are not compiled into the runtime.

The configured audio safeguard is 1 GiB for source files and decoded PCM. Responses allow 64 MiB, pending recognition PCM allows 64 MiB, CLI requests allow 4 MiB, and diagnostics allow 1 MiB. Metadata and probe checks allow 120 and 600 seconds. Saved-file and live ASR inference have no fixed client deadline; the resident service controls connection idleness. TTS endpoints and timeouts, wake-model location, and the media encoder come from `data/runtime.json`. Device selections, gain and listening preferences use the existing settings owners. Configuration has no environment overrides.

The saved-file CLI accepts a config filename and one request on stdin:

```sh
printf '%s\n' '{"path":"/absolute/path/recording.m4a","options":{"language":"Greek"}}' |
  .bin/audio-transcribe data/audio.json
```

The configured recognition model must match the resident service. To select another installed Qwen-compatible model, edit `model`, `modelPath` and `revision` in `data/audio.json`, then restart ASR. The service's read-only `/models` mount uses the host's `~/qwen3-asr-cpu` directory; `/models/asr-model` refers to the installed weights within that mount.

The native `host.Runtime` can also be used directly with `Call`, streaming
`Speech`, and `Close`. Its CPU detector and sample-loop player are embedded in
the library; applications supply the wake-model directory, resident service
configuration and optional shared ownership-lock path. Optional delivery and
playback-start callbacks let a standalone owner persist its own receipts without
coupling the engine to chat storage or an application protocol.
