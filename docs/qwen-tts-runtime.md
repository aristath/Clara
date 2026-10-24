# Qwen3-TTS runtime

`qwen3-tts-cpu.service` serves CPU-only speech on loopback port 8898. It exposes
`/health`, `/v1/voices`, `/v1/audio/speech/prepare`, `/v1/audio/speech/stream` and
`/v1/voice-clone-prompt`. Recognition runs independently on CPU port 8894.
The former CUDA speech gateway and its GPU worker registration are retired.
Image and video workers retain router-owned GPU handoffs.

The native engine is [qwen3-tts](https://github.com/gabriele-mastrapasqua/qwen3-tts),
pinned to `ef339be58a778b062e1c14382347964552eae007`, built with
`SIMD=avx512bf16` and OpenBLAS. Install `gcc`, `make` and `openblas-devel` in the
Clara toolbox, then run `scripts/provision-qwen-tts-cpu.py` there. It reuses the
existing pinned CustomVoice, VoiceDesign and Base checkpoints and the isolated
Qwen interpreter; it does not download another model or alter the chat runtime.
Install `scripts/qwen3-tts-cpu.service` in the user's systemd directory and enable
it. No backup copies are created by this procedure.

The service serializes CPU generations. A resident native CustomVoice process keeps
INT8 talker/code-predictor weights loaded with six threads, serial OpenBLAS and
four-frame PCM chunks. `scripts/qwen-tts-resident.c` links the pinned engine's public
API and bypasses its text composer; request controls apply directly, including the
per-request token budget. Input is one validated JSON line per generation. Output
is bounded length-prefixed PCM followed by explicit status and codec-frame count.
VoiceDesign and Base generation use disposable CLI processes on demand, releasing
CustomVoice first and restoring it afterward. Clone-prompt extraction similarly
runs its CPU SDK worker exclusively. `QWEN_TTS_CPU_THREADS` configures the thread
count. Cancellation reaps the active child before releasing admission; parent-death
signals prevent orphan workers. An interrupted resident voice reloads on next use.

`prepare` validates and resolves defaults and the actual random seed without
synthesizing. Core saves an `audio/vnd.clara.speech+json` recipe in the normal
owned asset store with text, complete effective input (including clone references),
model/revision and engine/driver revision. This is a JSON asset, not an audio file.
Replay validates that the model and engine still match. GET of the recipe downloads
JSON; GET with `?stream=1` streams regenerated Ogg/Opus for native media consumers
such as comic narration, without writing audio to disk. This is deliberate media
playback, not metadata preloading. Existing WAVs and recordings remain unchanged.

The generation stream is newline-delimited JSON: `audio` events carry base64 signed
16-bit little-endian, mono 24 kHz PCM; `done` carries actual model/revision,
controls, device, seed, duration, finish reason and timing. An `error` event or a
missing completion receipt is a failed generation. Core does not collect a final
WAV. With autoplay disabled or media-only generation, it saves only the recipe.

Core's selected output and the browser's explicit replay player buffer 1.5 seconds
before starting (or until EOF for shorter clips). Producer read-ahead is bounded;
starvation triggers refill, with no sample skipping or automatic resubmission.
Host playback preserves output selection, volume, Stop, microphone and breathing
coordination. Stop closes its inference stream; the recipe remains replayable.
The browser requests POST `/api/audio/speech/:id` only when Play is pressed and
uses bounded Web Audio scheduling. It cancels on Stop or unmount, and does not run
inference on metadata preload. Native narration uses bounded pipes and incremental
Opus encoding. No new permanent generated audio or deployment backups are created.

Saved JSON clone prompts retain their speaker vector, transcript and all 16
reference codes per frame. The adapter writes a temporary native QVCE v2 file
for generation; it does not replace, mutate or execute the saved JSON. Creating
a new reusable prompt runs the official SDK's reference encoder in a temporary
CPU-only process. The secondary decoder uses deterministic selection; its
unsupported sampling knobs and custom end-token/layout overrides are absent
from tools and rejected by the request schema.

```sh
curl --fail http://127.0.0.1:8898/health
curl --fail http://127.0.0.1:8898/v1/voices
```

Run `scripts/tests/test_qwen_tts_cpu.py` and `scripts/tests/test_qwen_speech.py`
with the provisioned Qwen interpreter. `scripts/tests/live_qwen_tts.py` checks
custom/design/clone generation, JSON prompt reuse and truncation. Measure time
to first audio separately from full generation time, cancel a stream and prove
its worker exits, and verify speech does not change GPU admission or unload the
chat model. Listen to natural and directed takes: transcription alone cannot
establish voice identity, delivery or continuity. See [usage](qwen-tts.md).

## Migrating existing generated speech

`python3 scripts/migrate-speech-recordings.py` converts explicitly approved owned
CustomVoice WAV asset IDs using their saved text, actual seed and supported
controls. Older CUDA decoder controls are omitted; regenerated delivery can differ
from the original performance. Unsigned 32-bit CUDA seeds are mapped to the native
31-bit range, with the original seed retained in provenance. Recordings without
speech provenance are refused.

Run `check --user USER --ids ID ...` first to validate the complete plan online,
without changing any files. After idle checks, stop `clara.service` and run
`publish --user USER --ids ID ...`.
This validates every candidate and current checkpoint, writes recipes, preserves
asset IDs and catalogue details, and updates only matching AUDIO part metadata in
chat Markdown. Other conversation bytes stay unchanged. No WAV is deleted here.
Existing catalogue recovery records are updated without creating new backups.

Start Core, then run `finalize --user USER --ids ID ...`. Each migrated ID must
resolve through Core and finish a complete CPU replay before its original WAV is
removed. Audio is checked as a stream without saving it. The sidecar records the
verified recipe hash before deletion, allowing interrupted cleanup to resume.
Changed originals, checkpoint mismatches, failed or truncated replays halt deletion.
The utility does not modify SOUL, memories, breathing presets or unrelated media.
