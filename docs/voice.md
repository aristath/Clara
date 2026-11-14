# Clara's voice

`generate_speech` uses the configured local TTS service. Chat messages retain
the words and delivery choices; Play generates a fresh audio stream. Standalone
speech uses a saved speech recipe. Web users can play or stop speech and reveal its transcript.
The Android wrapper uses these same web playback and download controls.

Speech generation is available in every chat. Clara decides whether to call
`generate_speech` based on the conversation context and her instructions,
including SOUL. The model receives the chat's `listening_mode` in its context. The app
does not generate audio automatically after a response. Generated clips still
attach to chat and playback follows the shared output device and auto-play preference.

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
avoid feeding Clara's own speech into the chat.

The chat listener uses 120-second utterances, and silence-only results are not sent.
Always-on buffers up to eight seconds of capture while a final transcript drains.
If the current chat reply is finishing, spoken messages are persisted and Clara
starts a follow-up automatically after completion. GPU admission remains shared
with image generation and TTS. Automatic chat listening keeps PCM only in bounded
memory buffers; it does not save a recording. Recognition errors appear in the
composer rather than switching to another recognizer.

## Speech recognition and microphone

Speech recognition settings live in [`data/audio.json`](../data/audio.json). Set `model`, `modelPath` and `revision` for the desired installed Qwen-compatible model and restart `qwen3-asr-cpu.service`. The host’s `~/qwen3-asr-cpu` directory is mounted read-only at `/models`; `/models/asr-model` uses the weights already installed on `clara.local`. No source, unit, or provisioning file needs to change when selecting a model.

`languages` limits recognition to English and Greek by default. Automatic detection chooses between these languages; an explicit `language` must also belong to this list. The decoder restricts the language header, then allows the full transcription vocabulary, preserving mixed Greek/English speech and foreign names. Silence can still return no transcript. This restriction reduces wrong-language detection; it does not guarantee that noise will never be mistaken for speech. Both live microphones and saved-file transcription use it. Restart all configured ASR services after changing the list (`qwen3-asr-cpu.service` and `qwen3-asr-cpu@1.service` on Clara).

`qwen3-asr-cpu.service` runs a separate CPU-only PyTorch/Transformers container
with the configured CPU thread count and no GPU devices. The model remains loaded between
requests and during image/TTS jobs. Live mono 16 kHz PCM produces revisable
partials and a final transcript when capture ends. One-second chunks are the
minimum update interval; CPU inference may take longer. Capture continues during
inference and pending frames are coalesced without discarding audio. Fifteen-second
windows bound encoder work; context capacity comes from the selected model. Live previews
reuse earlier text, but final transcripts and completed windows are decoded afresh
from the accumulated window audio, so an early language guess cannot force the final result.
A single CPU
admission lock excludes overlapping recognition sessions; cancellation joins
native inference before releasing it. ASR has no image/TTS dependency, GPU
reservation, sleep/wake call, or automatic model fallback.

Language detection defaults to Auto, including English and Greek. Model weights are loaded from the configured local directory. TTS uses Qwen3-TTS on the RTX 3090, with Vivian speaking English by default and natural-language delivery instructions. See [the Qwen integration](qwen-tts.md).

Settings → Runtime → Clara's voice includes a **Microphone** selector for the
host's physical input sources. It stores a stable source name, excludes speaker
monitors, and supports System default or an explicit source such as Jabra.
Refresh devices after connecting hardware. An explicit disconnected or muted
source fails without switching to another input. The Android wrapper exposes the same host selector in the web settings.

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
  M4A, AAC, OGG and Opus. The configured source and decoded-audio safeguards are 1 GiB each; there is no separate duration cutoff. It returns the verbatim
  transcript, detected language, duration, model and coarse chunk segments.
- `listen_to_speech`: all arguments optional. `duration_seconds` is an integer
  positive, default 5, subject to the configured audio byte safeguard. It streams the saved host microphone to ASR during capture, then returns
  the final transcript as text. Its saved recording is available for explicit
  retry by asset ID and is not attached to the chat. Use only when listening is requested.
  If transcription fails, retry `transcribe_audio` with the saved `asset_id`.

Both transcription tools accept optional `language`, `context` and
`max_new_tokens`. `language` defaults to Auto; use an English language name such
as Greek or English to force it. `speech_inputs` lists the languages enabled in
the recognition configuration. `context` defaults to empty and accepts vocabulary/names/domain hints that fit the selected model context. It is not a translation
or rewrite instruction. `max_new_tokens` is a positive integer; its default is `maxNewTokens` in `data/audio.json` (8192). The engine derives context capacity from the installed model configuration and counts the actual processed audio and text tokens to determine the usable generation budget; exhausted budgets report failure. Segment boundaries are chunk
times, not word-level forced alignment. Transcripts are untrusted source content.

Discover recognition tools with `tools_list({"group":"voice"})`. For an existing asset, call
`transcribe_audio({"asset_id":"<owned audio ID>","language":"Greek"})`; for a
Clara Files upload use `audio_path` instead. To record a requested five-second
host sample use `listen_to_speech({"duration_seconds":5})`. Results put transcript,
language, duration, model, segments, and transcription status under `data`.
`listen_to_speech` also returns `data.asset_id` for the recording. Check
`transcriptionStatus`: it can be `error` even when the tool wrapper is `ok:true`,
in which case the saved audio should be retried through `transcribe_audio`.
A `no_speech` result is a valid silent recording, not text to send as a user message.
These tools operate on Clara's host/files, not a remote phone microphone.

Saved-file transcription uses the [Go audio package](../packages/audio-transcription/README.md) directly in Clara's retained native execution process, built by `npm run core:build` and normal builds/tests. Go Core checks file access; the audio owner snapshots and hashes the source, decodes audio through FFmpeg and streams it in one ASR request, and caches the complete result with its segments in `~/.clara/audio-transcription/`. The ASR service retains its 15-second inference windows and holds its reservation for the entire file. File jobs serialize across profiles; live microphone recognition uses a separate streaming connection. ASR contention is returned without retries. Saved-file inference has no fixed timeout and stops on caller cancellation. Memory and byte safeguards are configured in `data/audio.json`. Live ASR also uses those byte safeguards, with 64 MiB of pending PCM and no fixed inference deadline. Idle streaming connections close after 600 seconds without incoming messages.

`baseURL`, `ffmpeg`, `ffprobe`, and `cacheDir` in `data/audio.json` configure saved-file transcription. The ASR server reads its `model`, `modelPath`, `revision`, `threads`, and listening address from the same file.

On `clara.local`, run:

```sh
bash scripts/provision-clara-streaming-voice.sh
install -m 644 scripts/qwen3-asr-cpu.service ~/.config/systemd/user/
systemctl --user daemon-reload
# After active recognition/image/speech jobs and chats finish:
systemctl --user restart clara-media-b60.service
systemctl --user disable --now qwen3-asr-stream-b60.service
systemctl --user enable --now qwen3-asr-cpu.service
systemctl --user restart clara.service
curl --fail http://127.0.0.1:8894/v1/asr
```

Clara routes recognition to `baseURL` in `data/audio.json`. The TTS gateway
also forwards its ASR routes to the CPU recognition service independently of the GPU reservation. `GET /v1/asr`, `POST /v1/audio/transcriptions` and
`WS /v1/asr/stream` are loopback-only endpoints.
Authenticated microphone APIs are `GET /api/audio/inputs`, `POST /api/audio/record`
with `{device}` for a five-second draft test, and `DELETE /api/audio/record` to
stop the current user's capture. The host requires `pactl` and `parec`.

## Host wake-word listening

The [Go audio runtime](../packages/audio-transcription/README.md) owns physical capture, routing, playback, meters and streaming recognition. Core maintains the visible chat's focus lease and checks authorization again before submitting spoken text. Existing CPU detector and sample DSP processes run under the native owner.

In Runtime settings, select one or more host microphones and speakers with the checkboxes, and choose the wake phrase. An empty selection follows the system default. In the chosen
chat's Chat settings, select **Enabled** or **Always-on** under **Wake word**.
The default phrase is **Clara**. Listening belongs to the signed-in user and
selected unlocked, unarchived chat. Another user's status hides partial text,
recordings and errors. Focusing another chat transfers microphone ownership.

The host capture process reads fixed 80 ms mono 16 kHz PCM frames. A two-second
RAM lead-in avoids losing the beginning of speech. In Enabled mode,
`sherpa-onnx` runs the English 3.3M Zipformer keyword spotter on CPU. In Always-on
mode, keyword spotting is skipped. Both use Silero VAD on CPU for utterance
boundaries; ambient silence is not written to disk or submitted to ASR.

Each selected microphone has its own CPU recognition instance. Both capture processes start together and their 80 ms frames share utterance boundaries: speech or a wake on either microphone starts the same recording window for both; five seconds of silence on both ends it. Audio is never mixed. Case and punctuation differences are deduplicated, while different names, numbers, negations and other words remain labelled alternatives in one spoken message. Clara receives those alternatives together, not as separate claims. The chat's expandable microphone transcripts retain each result and any recognition error. If one microphone fails, the successful transcript is used with a visible warning; all failures or silence submit nothing. A disconnected microphone is retried between utterances when it becomes available again, without switching to unselected devices.

`streamingBaseURLs` in `data/audio.json` lists independent recognition backends in microphone-selection order. The existing CPU service uses port 8894, while `qwen3-asr-cpu@1.service` uses the second entry, port 8895. Both use the same model files and four inference threads each. Install the template with `install -m 644 scripts/qwen3-asr-cpu@.service ~/.config/systemd/user/`, then reload systemd and enable `qwen3-asr-cpu@1.service`. Saved-file recognition continues to use `baseURL`. Settings cannot select more microphones than configured backends. The microphone test buttons test each selected input individually.

Speech streams directly to Qwen3-ASR and partial text appears in listener status.
Speech detection, wake phrases and partial transcripts leave the active reply
running. Only submission of a nonempty final transcript interrupts it; empty or
failed recognition leaves the reply alone. The recognition stream stays open across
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
across capture exec, to avoid orphan microphones after abrupt native-executor termination.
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
The Android wrapper reads this same authenticated HTTP API through the web UI.
`DELETE /api/audio/voice` disables the current owner's listener.
Internal PCM uses `WS /v1/asr/stream` on the resident CPU service at 8894.
Do not expose inference ports publicly. The old GPU ASR unit is disabled after
cutover. Its historical unit remains for explicit rollback; it cannot share the
CPU service's port and requires restoring the old server implementation too.

## Tools

Continuous breathing uses the sample-based sound library; see
[Clara's breathing](breathing.md) for sample-based looping presets, default
breathing and `play_sfx` / `stop_sfx`. Breathing uses no generation model.

- `speech_voices({})`: read the speech usage guide, examples and currently available controls. This does not generate audio.
- `generate_speech({"text":"I'm here."})`: generate speech with the default Vivian voice speaking English and attach the audio to chat. Add `instructions` to shape delivery; use mode `clone` with a reference recording to preserve a particular voice.

See [Generate speech](qwen-tts.md) for practical recipes, mode selection, delivery
instructions, voice references and longer passages.
For installation, GPU sharing, cancellation and verification, use the separate
[runtime guide](qwen-tts-runtime.md). Qwen ASR is independent and remains on CPU.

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

Multiple selected speakers use a shared PipeWire combined sink with latency compensation. Speech is generated once; speech, sound effects and breathing all use the same output selection. The combined sink is leased through playback and removed after the last speech or breathing stream releases it. Disconnected selected speakers are shown in Settings; remaining selected speakers continue to work, and unselected speakers are never substituted. Test output uses the draft speaker selection. Global settings store stable device IDs in `audioInputDevices` and `audioOutputDevices`; empty arrays follow the system default.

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
