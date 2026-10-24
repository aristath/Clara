# Qwen3-TTS runtime

`qwen3-tts-cpu.service` serves CPU-only speech on loopback port 8898. It exposes
`/health`, `/v1/voices`, `/v1/audio/speech/stream`, `/v1/audio/speech` and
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

The service serializes CPU generations. Each request owns a disposable native
process with INT8 talker/code-predictor weights, six threads, serial OpenBLAS,
CPU-only backend selection, four-frame audio chunks and literal text mode.
Model loading is included in request latency. `QWEN_TTS_CPU_THREADS` configures
the thread count. Cancellation reaps the child before releasing admission;
parent-death signals prevent an orphan engine surviving the gateway.

The stream is newline-delimited JSON: `audio` events carry base64 signed
16-bit little-endian, mono 24 kHz PCM; `done` carries actual model/revision,
controls, device, seed, sample count/duration, finish reason and timing. An
`error` event or a missing completion receipt is a failed generation. Core
plays chunks immediately on the selected host output when autoplay is enabled,
using the same gain, Stop control, listening pause and breathing gate as saved
speech. It assembles and saves the final WAV once. A playback failure does not
cancel successful generation or cause a second playback/generation attempt.
With autoplay disabled or media-only generation, the same stream is collected
and saved without playback. The web/phone attachment is the completed clip.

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
