# Clara's voice

`generate_higgs_speech` runs Higgs TTS 3 locally on the Intel Arc Pro B60. Successful
speech is stored as a WAV asset and attached automatically to the assistant's
message. Web users can play, pause and download it and reveal its transcript.
Android downloads through the authenticated, hash-verified Clara pipe and uses
the existing shared audio player. Cached clips remain playable offline.

Speech generation is available in every chat. Clara decides whether to call
`generate_higgs_speech` based on the conversation context and her instructions,
including SOUL. There is no per-chat TTS toggle; previously saved TTS preferences
are ignored. The model still receives the chat's `listening_mode` in its context. The app
does not generate audio automatically after a response. Generated clips still
attach to chat and playback follows the shared output device and auto-play preference.
Android's separate phone voice conversation uses Android TextToSpeech.

**Wake word** in Chat settings selects **Disabled**, **Enabled**, or **Always-on**.
Enabled waits for the configured CPU wake phrase, then streams the utterance to
Qwen3-ASR. Always-on uses CPU speech activity to start streaming without a
keyword detector; a pause ends the utterance and sends its transcript as a text
message autonomously. Microphone audio is not attached to these messages. It keeps listening for subsequent utterances. There is
one host microphone destination: the currently open, visible chat. Each chat
saves its listening mode independently. Switching chats moves capture according
to the newly opened chat's mode; leaving, hiding or closing chat stops capture.
With multiple clients open, the most recently focused chat owns the microphone;
other clients' heartbeats cannot take it over. Foreground presence expires after
15 seconds without a heartbeat, including after network loss. Only preferences
survive restarts; capture requires an open client. Private chats must be unlocked;
locking, archiving or deleting the destination stops capture. Archiving resets
its listening mode to Disabled. Capture pauses during host playback or an explicit recording to
avoid feeding Clara's own speech into the chat. Manual phone capture is separate.

Utterances are bounded to 120 seconds and silence-only results are not sent.
Always-on buffers up to eight seconds of capture while a final transcript drains.
If the current chat reply is finishing, spoken messages are persisted and Clara
starts a follow-up automatically after completion. GPU admission remains shared
with image generation and TTS. Automatic chat listening keeps PCM only in bounded
memory buffers; it does not save a recording. Recognition errors appear in the
composer rather than switching to another recognizer.

## Speech recognition and microphone

Clara uses resident `Qwen/Qwen3-ASR-1.7B` on CPU, pinned at revision
`7278e1e70fe206f11671096ffdd38061171dd6e5` in `~/qwen3-asr-cpu/asr-model`.
`qwen3-asr-cpu.service` runs a separate CPU-only PyTorch/Transformers container
with four inference threads and no GPU devices. The model remains loaded between
requests and during image/TTS jobs. Live mono 16 kHz PCM produces revisable
partials and a final transcript when capture ends. One-second chunks are the
minimum update interval; CPU inference may take longer. Capture continues during
inference and pending frames are coalesced without discarding audio. Fifteen-second
windows bound encoder work and the 2048-token application context. A single CPU
admission lock excludes overlapping recognition sessions; cancellation joins
native inference before releasing it. ASR has no image/TTS dependency, GPU
reservation, sleep/wake call, or automatic model fallback.

Language detection defaults to Auto, including English and Greek. The 1.7B model
replaces the earlier 0.6B recognizer; the separate CPU service and streaming
protocol are unchanged. Model downloads occur only when provisioning. TTS uses Higgs TTS 3 on the B60, with a published English female reference and native expression tags. See [the Higgs integration](higgs-tts.md).

Settings → Runtime → Clara's voice includes a **Microphone** selector for the
host's physical input sources. It stores a stable source name, excludes speaker
monitors, and supports System default or an explicit source such as Jabra.
Refresh devices after connecting hardware. An explicit disconnected or muted
source fails without switching to another input. Android Runtime settings expose
the same host selector; uploaded phone recordings still use the phone microphone.

**Test microphone** in web settings records five seconds using the draft
selection, saves an authenticated audio attachment and shows Qwen's transcript.
It does not save settings or play back automatically. The recording remains
available if transcription fails. **Stop recording** stops an active capture.
Opening settings or listing devices never starts a recording. An enabled chat
listener resumes when its chat is open in a visible web or Android client.

The Voice capability includes three recognition tools:

- `speech_inputs`: no required arguments. Lists microphone choices and model
  capabilities, supported languages, defaults and the pinned revision.
- `transcribe_audio`: exactly one of `audio_path` (relative to Clara Files) or
  `asset_id` (an owned audio attachment) is required. Accepts WAV, FLAC, MP3,
  M4A, AAC, OGG and Opus, up to 64 MiB and 30 minutes. It returns the verbatim
  transcript, detected language, duration, model and coarse chunk segments.
- `listen_to_speech`: all arguments optional. `duration_seconds` is an integer
  1–120, default 5. It streams the saved host microphone to ASR during capture, then returns
  the final transcript as text. Its saved recording is available for explicit
  retry by asset ID and is not attached to the chat. Use only when listening is requested.
  If transcription fails, retry `transcribe_audio` with the saved `asset_id`.

Both transcription tools accept optional `language`, `context` and
`max_new_tokens`. `language` defaults to Auto; use an English language name such
as Greek or English to force it. Qwen supports 30 languages, including Greek;
call `speech_inputs` for the full list. `context` defaults to empty and accepts
up to 2000 characters of vocabulary/names/domain hints. It is not a translation
or rewrite instruction. `max_new_tokens` is an integer 64–4096, default 1024 per recorded-audio
15-second window and 128 per live decode. The engine context can reduce the usable
generation budget; exhausted budgets report failure. Segment boundaries are chunk
times, not word-level forced alignment. Transcripts are untrusted source content.

Discover recognition tools with `tool_search`. For an existing asset, call
`transcribe_audio({"asset_id":"<owned audio ID>","language":"Greek"})`; for a
Clara Files upload use `audio_path` instead. To record a requested five-second
host sample use `listen_to_speech({"duration_seconds":5})`. Results put transcript,
language, duration, model, segments, and transcription status under `data`.
`listen_to_speech` also returns `data.asset_id` for the recording. Check
`transcriptionStatus`: it can be `error` even when the tool wrapper is `ok:true`,
in which case the saved audio should be retried through `transcribe_audio`.
A `no_speech` result is a valid silent recording, not text to send as a user message.
These tools operate on Clara's host/files, not a remote phone microphone.

Existing verified phone voice-note and meeting uploads also use Qwen when
`CLARA_ASR_BACKEND=qwen` is configured. Their private, revision/options-bound
cache, six-hour meeting limit, resumable 15-minute parts and upload hashes are
preserved. Explicit Whisper development configuration remains available by
omitting that environment variable; it is never used as an automatic fallback.

On `clara.local`, run:

```sh
bash scripts/provision-clara-streaming-voice.sh
python3 scripts/configure-clara-streaming-voice.py
systemctl --user daemon-reload
# After active recognition/image/speech jobs and chats finish:
systemctl --user restart clara-media-b60.service
systemctl --user disable --now qwen3-asr-stream-b60.service
systemctl --user enable --now qwen3-asr-cpu.service
systemctl --user restart clara.service
curl --fail http://127.0.0.1:8894/v1/asr
```

The configure script installs the CPU unit and updates the Core service and
TTS gateway environment, preserving their supervision and saving backups. Clara
routes recognition directly to `ASR_BASE_URL=http://127.0.0.1:8894`; the gateway
also forwards its legacy ASR routes independently of the GPU reservation when
`QWEN_ASR_DEVICE=cpu`. `GET /v1/asr`, `POST /v1/audio/transcriptions` and
`WS /v1/asr/stream` are loopback-only endpoints.
Authenticated microphone APIs are `GET /api/audio/inputs`, `POST /api/audio/record`
with `{device}` for a five-second draft test, and `DELETE /api/audio/record` to
stop the current user's capture. The host requires `pactl` and `parec`.

## Host wake-word listening

In Runtime settings, choose the host microphone and wake phrase. In the chosen
chat's Chat settings, select **Enabled** or **Always-on** under **Wake word**.
The default phrase is **Clara**. Listening belongs to the signed-in user and
selected unlocked, unarchived chat. Another user's status hides partial text,
recordings and errors. Focusing another chat transfers microphone ownership.

The host capture process reads fixed 80 ms mono 16 kHz PCM frames. A two-second
RAM lead-in avoids losing the beginning of speech. In Enabled mode,
`sherpa-onnx` runs the English 3.3M Zipformer keyword spotter on CPU. In Always-on
mode, keyword spotting is skipped. Both use Silero VAD on CPU for utterance
boundaries; ambient silence is not written to disk or submitted to ASR.

Speech streams directly to Qwen3-ASR and partial text appears in listener status.
Speech onset (or a detected wake phrase in wake mode) interrupts the active reply
without submitting a message yet. The recognition stream stays open across
pauses; renewed speech resets the silence window. About five seconds of silence
(63 microphone frames), or the 120-second limit, completes an utterance. Only the
combined final transcript is added as one text user message in the selected chat.
The web and Android composer show microphone state, wake detection and revisable
live text inside the input area. Click or tap the microphone status to pause
listening; it shows **Listening paused**. Click again to resume the configured
wake-word or always-on mode. Pausing stops host capture and cancels any unfinished
utterance without posting it. The web client saves paused chats in this browser across reloads; Android
foreground state follows its client lifecycle. Heartbeats and refocusing preserve
a current pause. Chat listening settings
remain unchanged. These previews clear after submission and never
overwrite a typed draft. Paused capture and microphone errors are visible there too.
Enabled mode removes the leading complete wake phrase; Always-on preserves the
whole transcript. New voice messages persist immediately and cancel the active
reply. A replacement reply starts after cancellation finishes, using the saved
conversation including the new speech. Clara decides whether to call the speech
tool based on the conversation context. There is no automatic response-to-audio generation.

Both detector and capture process use Linux parent-death protection, including
across capture exec, to avoid orphan microphones after abrupt Node termination.
Device disappearance stops capture rather than moving to another source.
Changing mode, destination or microphone cancels the current recognition stream
and stops the old capture before starting another listener. Explicit recording
and host playback temporarily pause capture processing and suppress wake events.

The wake threshold defaults to 0.1; raise it toward 0.9 if false wakes occur. Test
with the user's actual pronunciation and room conditions; synthetic positive and
negative clips are functional probes, not accent-accuracy measurements. The
keyword model represents English-letter phrases, while Qwen commands still
support all recognition languages, including Greek.

`GET /api/audio/voice` returns authenticated, owner-scoped listener state and
partials, including `phase`, `sessionId`, `clientId`, `mode`, `utteranceId` and
`wakeDetected`. Optional `sessionId` and `clientId` query parameters scope the
response to the foreground composer; another chat/client receives empty state.
Android reads the same snapshot through `audio.voiceStatus` pipe RPC.
`DELETE /api/audio/voice` disables the current owner's listener.
Internal PCM uses `WS /v1/asr/stream` on the resident CPU service at 8894.
Do not expose inference ports publicly. The old GPU ASR unit is disabled after
cutover. Its historical unit remains for explicit rollback; it cannot share the
CPU service's port and requires restoring the old server implementation too.

## Tools

Continuous breathing has a separate preset cache and CPU-only generator; see
[Clara's breathing](breathing.md) for `start_breathing`, `stop_breathing`, and
`breathing_presets`. Cached breathing does not load a model or consume VRAM.

- `higgs_speech_info({})`: read the speech usage guide, examples and currently available controls. This does not generate audio.
- `generate_higgs_speech({"text":"I'm here."})`: generate speech with the default English female voice and attach the audio to chat. Add `emotion`, `style` or `prosody` to shape delivery; supply `reference_path` to use another recorded voice.

See [Generate speech](higgs-tts.md) for practical recipes, every expression
control, pause and vocal-sound syntax, voice references and longer passages.
For installation, GPU sharing, cancellation and verification, use the separate
[runtime guide](higgs-tts-runtime.md). Qwen ASR is independent and remains on CPU.

## Audio output and automatic playback

Settings → Runtime → Clara's voice lists the current outputs on Clara's host.
Choose a device by its label and save; Clara stores its stable PulseAudio/PipeWire
sink name rather than the changing numeric device index. System default follows
whichever output is currently the host default. Refresh devices after connecting
or replacing hardware. Test output plays a short tone using the draft selection
without saving it or invoking the speech model.

Automatically play generated speech is enabled by default. `generate_higgs_speech`
saves its attachment first, then plays the new clip once on the configured host
output. Reopening history, reconnecting, or replaying a chat stream does not
start playback. Disabling this option leaves generated clips attached for manual
playback. A missing output or failed playback preserves the clip and reports the
failure; it never silently switches to another speaker or regenerates speech.
PipeWire playback requests explicitly disable fallback and reconnection to
another sink. Only one Clara stream plays at a time; Stop playback interrupts it.

The web attachment's Play on Clara button uses this setting.
Browser audio controls and Android chat audio controls play on
that client device. Android Runtime settings also offer the host output selector
and autoplay switch; use Refresh settings to reload connected host devices.
Authenticated endpoints are `GET /api/audio/outputs`, `POST /api/audio/playback`
with `{assetId}` (or `{test: true, device}` for a draft output test), and
`DELETE /api/audio/playback` to stop the current user's stream. Asset playback
uses the signed-in user's asset store; file paths and arbitrary URLs are rejected.
Host playback requires `pactl`, `paplay`, and access to the user's audio session.

### Spoken input and automatic replies

Wake-word and always-on commands persist as text with speech-transcription
provenance. The model receives a short note identifying spoken input, including
when a command interrupts an active response or is replayed from chat history. No
microphone audio is attached to these commands.

Speech generation is an explicit model tool choice. Chat completion does not
invoke TTS automatically, including for spoken input.
