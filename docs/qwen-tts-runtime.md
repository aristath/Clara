# Qwen3-TTS runtime

The model-free `clara-media.service` gateway exposes `/health`, `/v1/voices`, `/v1/audio/speech` and `/v1/voice-clone-prompt` on port 8893. ASR is independent on CPU; image/video retain their own router workers.

The disposable speech worker uses `~/qwen3-tts-cuda/.venv/bin/python`, `scripts/qwen3-tts-worker.py` and full BF16 weights with SDPA on the RTX 3090. No device fallback is permitted. `scripts/provision-qwen-tts.py`, run inside the existing `clara` toolbox with Python 3.12 and uv, provisions an overlay of Qwen SDK 0.1.1 and Transformers 4.57.3 over the qualified shared CUDA Torch environment, without replacing shared image/video packages. Retained CustomVoice, VoiceDesign and Base checkpoints live under `~/qwen3-tts-b60/models` and are linked into the new CUDA runtime. The manifest pins each revision.

`~/.config/inference-router/media.json` registers speech with the isolated Python and worker script, timeout 900 seconds. `scripts/configure-single-gpu-media.py` describes the complete media setup; preserve custom image/video registrations when changing speech on an existing installation. Router config is read at startup. Prove Clara and the router idle before restarting services. Keep offline model loading enabled.

```sh
curl --fail http://127.0.0.1:8893/v1/voices
curl --fail http://127.0.0.1:8893/health
```

`X-TTS-Metadata` reports actual generation options, model/revision, seed, finish reason, generated steps, duration, timing and peak allocated bytes. The gateway itself holds no GPU model. Worker stdout is reserved for one JSON result; SDK diagnostics go to stderr.

Run `scripts/tests/test_clara_media_server.py` and `scripts/tests/test_qwen_speech.py` using the provisioned Qwen interpreter. `scripts/tests/live_qwen_tts.py` qualifies design, custom, cloning, prompt reuse and truncation through the gateway and saves WAVs plus metadata. Also cancel a long live request and confirm the worker exits before inference restoration. Listen to natural and directed takes; transcription alone cannot establish voice or delivery quality. See [usage](qwen-tts.md).
