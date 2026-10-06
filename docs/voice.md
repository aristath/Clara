# Clara's voice

`generate_speech` runs Qwen3-TTS locally on the Intel Arc Pro B60. Successful
speech is stored as a WAV asset and attached automatically to the assistant's
message. Web users can play, pause and download it and reveal its transcript.
Android downloads through the authenticated, hash-verified Clara pipe and uses
the existing shared audio player. Cached clips remain playable offline. Terminal
users can run `/audio N` to open a clip in the desktop audio player.

This supplies speech tools and chat attachments. Android's continuous voice
conversation currently uses Android TextToSpeech for ordinary text replies.

## Tools

- `speech_voices`: list voices, languages, installed model revisions and default voice.
- `generate_speech`: speak `text` (up to 2000 characters). `mode` defaults to
  `custom`, `language` to `Auto`, and `filename` to `clara-speech.wav`.
  Custom mode accepts a built-in `voice` and optional delivery `instructions`.
  Design mode requires `instructions` describing a voice. Clone mode requires
  a local `reference_path` and the recording's exact `reference_text`.

Serena is the initial default. Built-in alternatives include Vivian, Uncle_Fu,
Dylan, Eric, Ryan, Aiden, Ono_Anna and Sohee. Clone recordings must be 1–30
seconds, mono or stereo, and at most 10 MiB; WAV or FLAC is recommended.
No reference URLs are fetched. Only one speech request runs at a time; a busy
backend returns an error instead of queueing or duplicating inference.

Qwen officially supports Chinese, English, Japanese, Korean, German, French,
Russian, Portuguese, Spanish and Italian. Greek is not advertised as supported.
See the [official Qwen3-TTS documentation](https://github.com/QwenLM/Qwen3-TTS).

## Production setup

On `clara.local`, from the Clara checkout, after current image jobs have finished:

```sh
bash scripts/provision-qwen3-tts.sh
install -m 644 systemd/qwen3-tts-b60.service ~/.config/systemd/user/
python3 scripts/configure-b60-image-gateway.py
systemctl --user daemon-reload
systemctl --user restart qwen-image21-b60.service
systemctl --user enable --now qwen3-tts-b60.service
curl --fail http://127.0.0.1:8893/health
```

The isolated Python 3.12 environment lives in `~/qwen3-tts-b60/.venv`. Its Python
is provided by the existing `clara` Toolbox, so the systemd unit runs it there.
The provisioner installs pinned PyTorch XPU and Qwen packages and downloads the
three official 1.7B models. Each model's exact revision is recorded in
`model-manifest.json` and reused on subsequent provisioning. The serving process
loads local files only. Speech models are loaded on demand and fully unloaded after every request,
including failures and cancellation. Keeping even idle speech weights on the B60
leaves too little headroom for 1024-pixel image inference.

`ONEAPI_DEVICE_SELECTOR=level_zero:gpu` exposes Intel compute devices. Startup
requires exactly one XPU named Arc Pro B60; model and tokenizer parameters are
verified on XPU. CPU, CUDA and ROCm fallback is disabled. Intel compute drivers
are prerequisites; the provisioner does not alter GPU drivers.

The API binds to loopback port 8893. Clara uses `TTS_BASE_URL` (default
`http://127.0.0.1:8893`) and `TTS_TIMEOUT_MS` (default 600000, maximum 900000).
For development, use an SSH tunnel rather than exposing this API publicly.
The service accepts `QWEN_TTS_VOICE`, `QWEN_TTS_ROOT` and `QWEN_TTS_PORT` as
environment variables passed to the Python process (add `--env NAME=value` in
a systemd ExecStart override because it runs inside Toolbox).

Client cancellation stops generation at the next decoder step; the busy lock is
held until the worker exits. Generation has a 540-second deadline and an audio
length limit. Split long passages into smaller requests. Results are never
automatically resubmitted after a failure, and no text or reference recordings
are written to the service log.

## Sharing the B60 with image generation

The same serving process provides an image gateway at the existing port 1234.
The image service runs privately on `127.0.0.1:1235`; the configuration helper
changes only its bind address and port, and saves `run.sh.before-tts-gateway`.
The original image API and frontend remain available through port 1234.
Read-only requests and image cancellation are forwarded without acquiring the
GPU. Generation reserves the B60 until the native job is completed, failed or
cancelled; cancelling a running image does not release the reservation early.
An overlapping generation returns HTTP 409 before another job is submitted.

The gateway persists image ownership in `~/qwen3-tts-b60/image-active.json` so a
restart can resume monitoring the job. If a submission response is lost, it
keeps the GPU reserved because the image job may still be running. `/health`
reports this condition. Reconcile or restart the image backend before removing
an unknown lease and restarting the gateway; never clear it while an image job
is active. Ordinary image jobs release their lease automatically.

To roll back the gateway, stop `qwen3-tts-b60.service`, restore the image
`run.sh.before-tts-gateway` backup, and restart `qwen-image21-b60.service`.
Do this after generation finishes. Speech tools will be unavailable until the
speech service is restored.

Run GPU ownership regression tests inside the provisioned environment:

```sh
podman exec --user "$USER" clara "$HOME/qwen3-tts-b60/.venv/bin/python" \
  "$HOME/clara/scripts/tests/test_qwen3_tts_server.py"
```

## Audio output and automatic playback

Settings → Runtime → Clara's voice lists the current outputs on Clara's host.
Choose a device by its label and save; Clara stores its stable PulseAudio/PipeWire
sink name rather than the changing numeric device index. System default follows
whichever output is currently the host default. Refresh devices after connecting
or replacing hardware. Test output plays a short tone using the draft selection
without saving it or invoking the speech model.

Automatically play generated speech is enabled by default. `generate_speech`
saves its attachment first, then plays the new clip once on the configured host
output. Reopening history, reconnecting, or replaying a chat stream does not
start playback. Disabling this option leaves generated clips attached for manual
playback. A missing output or failed playback preserves the clip and reports the
failure; it never silently switches to another speaker or regenerates speech.
PipeWire playback requests explicitly disable fallback and reconnection to
another sink. Only one Clara stream plays at a time; Stop playback interrupts it.

The web attachment's Play on Clara button and the TUI `/audio N` command use this
same setting. Browser audio controls and Android chat audio controls play on
that client device. Android Runtime settings also offer the host output selector
and autoplay switch; use Refresh settings to reload connected host devices.
Authenticated endpoints are `GET /api/audio/outputs`, `POST /api/audio/playback`
with `{assetId}` (or `{test: true, device}` for a draft output test), and
`DELETE /api/audio/playback` to stop the current user's stream. Asset playback
uses the signed-in user's asset store; file paths and arbitrary URLs are rejected.
Host playback requires `pactl`, `paplay`, and access to the user's audio session.
