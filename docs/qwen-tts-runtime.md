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
runs its CPU SDK worker exclusively. `speech.threads` in [runtime settings](../data/runtime.json) configures the thread
count. Cancellation reaps the active child before releasing admission; parent-death
signals prevent orphan workers. An interrupted resident voice reloads on next use.

`prepare` validates and resolves defaults and the actual random seed without
synthesizing. For chat speech, the AUDIO part in the chat Markdown owns its complete
`speech` settings beside the spoken transcript: voice, language and delivery
instructions (plus a voice description or compact clone prompt when used). It has no media
asset or separate recipe file. Clone references are converted into compact reusable
voice prompts before embedding, so replay remains independent of the source file.

Replay requests include the chat session ID and attachment ID. Core resolves the
speech settings from that owned, unlocked chat, including a message still streaming; it never
accepts replay instructions from the browser. Removing the message or chat removes
its replay data. Media-library deletion cannot break chat speech.

Standalone narration retains internal speech data
because it has no chat message to own it. This internal data is excluded from
media-library lists and tag vocabulary. Explicit native playback still streams
regenerated Ogg/Opus through `?stream=1`; ordinary recordings remain normal media.

The generation stream is newline-delimited JSON: `audio` events carry base64 signed
16-bit little-endian, mono 24 kHz PCM; `done` carries actual model/revision,
controls, device, seed, duration, finish reason and timing. An `error` event or a
missing completion receipt is a failed generation. Core does not collect a final
WAV. With autoplay disabled or media-only generation, it saves only words and delivery settings.

Core's selected output and the browser's explicit replay player buffer 1.5 seconds
before starting (or until EOF for shorter clips). Producer read-ahead is bounded;
starvation triggers refill, with no sample skipping or automatic resubmission.
Host playback preserves output selection, volume, Stop, microphone and breathing
coordination. Stop closes its inference stream; the saved words remain replayable.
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

## Existing speech

Chat audio parts retain their transcript, voice and delivery instructions. The
chat-storage conversion preserves these fields; replay still regenerates and
streams speech on demand. Standalone media retains its own metadata. The earlier
one-time WAV/recipe conversion utilities are retired with the old chat format.
