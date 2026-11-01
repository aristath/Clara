# Audio transcription

A standalone Go package and CLI for saved audio, using FFmpeg and the resident ASR service. Filesystem operations and durable cache publication use Clara’s shared storage package.

`Transcribe(ctx, Config, path, Options)` snapshots and hashes the input, checks its cache, decodes mono 16 kHz PCM, and streams it to ASR in one request. The configured audio safeguard is 1 GiB for both source files and decoded PCM (about nine hours at 16 kHz mono). There is no separate duration cutoff or inference timeout; the caller can cancel. The returned transcript includes language, model, duration, status and segments. Errors and contention are returned without retries.

The cache is one private JSON file per source/model/revision/options combination. Fresh and cached results use the same schema. There are no queues, profiles, checkpoints, backend fallbacks or legacy readers in this package. Clara owns authorization and scheduling; the existing Python service owns inference.

Build and check from the repository root:

```sh
npm run audio:build
npm run audio:check
```

Settings live in [`data/audio.json`](../../data/audio.json). The selected `model`, endpoint, cache directory, executable paths, generation default (`maxNewTokens`) and resource safeguards (`limits`) come from this file, with no environment overrides. `limits` allows 64 MiB responses, 4 MiB CLI requests and 1 MiB diagnostics; metadata and probe checks allow 120 and 600 seconds. There are no separate transcript-character caps. Live recognition uses the same audio safeguard, a 64 MiB pending-audio buffer and a 600-second connection idle timeout; CPU inference has no fixed deadline. The model configuration and actual processor token count determine context capacity. Cache paths resolve relative to the config file. FFmpeg paths are absolute.

The CLI takes the config filename and reads one audio request from stdin:

```sh
printf '%s\n' '{"path":"/absolute/path/recording.m4a","options":{"language":"Greek"}}' |
  .bin/audio-transcribe data/audio.json
```

The Go API also provides `LoadConfig(filename)`. The configured model must match the resident service. To select another installed Qwen-compatible model, edit `model`, `modelPath` and `revision` in `data/audio.json`, then restart ASR. The service reads existing local weights. Its read-only `/models` mount is the host’s `~/qwen3-asr-cpu` directory; the current `modelPath` `/models/asr-model` resolves to the model already installed on `clara.local`. Model names are not compiled into the package, client, or server.

SIGTERM cancels the operation and waits for local decoder cleanup. It does not terminate the resident inference service.
