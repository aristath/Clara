# Higgs TTS 3 installation and runtime

For generating speech, voices and expression controls, read the
[speech usage guide](higgs-tts.md). This document covers service operation.

Clara now uses the [single GPU media handoff](single-gpu-media.md) for CUDA
speech, images and video. The B60 installation below is retained as legacy
runtime documentation.

## Legacy B60 installation and runtime

Run on **clara.local**, not the workstation:

```sh
bash scripts/provision-higgs-tts.sh
# After active image/speech requests finish:
install -m 644 systemd/clara-media-b60.service ~/.config/systemd/user/
systemctl --user disable --now qwen3-tts-b60.service
systemctl --user daemon-reload
systemctl --user enable --now clara-media-b60.service
curl --fail http://127.0.0.1:8893/health
curl --fail http://127.0.0.1:8893/v1/higgs/info
```

The isolated Python 3.12 runtime is `~/higgs-tts-b60/.venv`, inside the existing
Clara Toolbox. Provisioning verifies pinned official weight hashes and stores
model/codec/reference provenance in `model-manifest.json`. Serving is offline.
The original weights run through a reviewed, vendored PyTorch adapter; see
[adapter provenance](../scripts/higgs/NOTICE.md). Loading rejects missing weights,
checks the tied audio head, and verifies all model/codec parameters on XPU.
The backbone uses BF16; the audio codec uses FP32 to avoid unstable decoding.
Exactly one XPU named Arc Pro B60 is required. There is no CPU/CUDA fallback.

`clara-media-b60.service` runs `scripts/clara-media-server.py`. Each request runs in a disposable native worker process. The Transformers codec
retained roughly 0.8 GB of XPU tensors per request during qualification despite
explicit unload/GC. The worker exits and is reaped before the parent releases
the GPU lock, guaranteeing that image generation regains the process’s VRAM.
Workers inherit the lock descriptor and receive a parent-death kill signal, so
an abrupt gateway exit cannot leave unreserved native inference running. The existing image gateway at port 1234, private image backend at 1235 and
CPU ASR proxy are preserved. The shared lock and durable image lease retain the
historical `~/qwen3-tts-b60/` coordination directory; that directory name does not
mean Qwen is serving. Old Qwen model files can remain as inactive rollback data.

The speech API listens on loopback 8893. Clara's `TTS_BASE_URL` defaults there;
`TTS_TIMEOUT_MS` defaults to 900000. Inference cancellation/deadline is checked at
every decoder step. Cancellation signals the worker, then kills it if it fails
to exit within five seconds; it is always reaped before GPU ownership is released. Native
inference has an 840-second deadline, including load. No automatic retries occur.
Generation logs contain model/device/timing/token-count/finish-reason/peak-memory
metadata, never spoken text or reference bytes. The result and asset provenance
include the same metadata. Only the most recent metadata is exposed by health.

Unit/contract and ownership tests:

```sh
podman exec --user "$USER" clara "$HOME/higgs-tts-b60/.venv/bin/python" \
  "$HOME/clara/scripts/tests/test_clara_media_server.py"
npx vitest run src/lib/server/tools/higgs-speech.test.ts \
  src/lib/server/integrations/higgs-tts.test.ts
```

Live qualification should generate native-reference, custom-reference and
unconditioned speech, vary expression with fixed words/seed, transcribe the
result, and check cancellation plus idle VRAM/GPU-lock release. ASR and image
metadata must remain healthy across cutover. Audition the actual clips before
making claims about convincing emotional acting.
