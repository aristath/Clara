# Android voice notes

Clara's Android chat composer records complete voice notes without handing the
microphone, audio, or transcript to a cloud service. Recording, review,
resumable transfer, and Clara-box transcription are one durable workflow; the
audio becomes ordinary Clara Files context rather than a separate mobile-only
message type.

## Recording and review

Recording starts only after the user chooses **Record voice note** and grants
Android's microphone permission. A microphone foreground service owns the
`MediaRecorder`, audio focus, and private recording notification, so rotation,
navigation, or activity recreation cannot silently stop or lose an active
recording. The notification exposes Pause, Resume, Finish, and Discard. Audio
focus loss pauses rather than continuing over another call or recorder.

Recordings use AAC audio in an MPEG-4 container (`audio/mp4`, `.m4a`). A note is
limited to 30 minutes and 64 MiB. The app finalizes through an atomic rename and
keeps one app-private draft in no-backup storage. On process restart it restores
a finished note for review and removes interrupted partial files. The review
strip provides real playback, pause, seek, duration, and size before **Add**;
discard removes the private file.

The app requests no media-library permission. Its own `FileProvider` grants
only the URI needed by Clara's durable upload staging, and application backups
are disabled.

## Cloudflare transfer and transcription

Adding a reviewed note copies it into the same crash-safe local upload queue as
other chat attachments. The authenticated Clara Pipe transfers
it through the paired v4 Cloudflare endpoint; there is no LAN fallback or second route. The
upload is resumable by stable ID and SHA-256. The composer distinguishes byte
transfer from **Transcribing on Clara…**, and Cancel interrupts active box-side
inference instead of waiting behind it.

Core accepts the transcription request only for a verified workspace audio
upload no larger than 64 MiB. It probes duration with `ffprobe`, converts the
input to 16 kHz mono PCM with `ffmpeg`, and transcribes through the configured
local recognition backend. The deployed recording backend is Qwen3-ASR-1.7B
on CPU (`CLARA_ASR_BACKEND=qwen`); explicit Whisper configuration is also
supported for development. The file remains in private upload
staging until transcription succeeds; failed, disconnected, and timed-out jobs
remain resumable. Explicit cancellation aborts the subprocess and removes
staging. A dropped connection aborts CPU work but preserves the upload for a
later retry.

Successful audio is published under
`@/Incoming/Android/<upload-id>/Voice note.m4a`. The transcript, detected
language, duration, model name, and `complete` or `no_speech` status return in
the final upload acknowledgement and enter the existing chat external-context
envelope. Clara therefore receives both the original audio path and the local
transcript. A valid silent recording is represented as `no_speech`; it is not
misreported as a failed upload.

Transcripts are cached privately by audio SHA-256, transcription profile,
and recognition fingerprint (including Qwen model revision/options, or verified
Whisper model SHA-256) under Clara's edge data. The directory is mode `0700` and cache files
are mode `0600`. Cached values are schema- and bounds-checked before reuse.
Only one transcription runs at once, the bounded queue rejects excess work,
subprocess output is bounded, and conversion/inference have hard timeouts.

## Box runtime

The primary CPU recognition service is `qwen3-asr-cpu.service` on port 8894.
It serves pinned Qwen3-ASR-1.7B through a separate CPU Transformers container;
recordings choose it with `CLARA_ASR_BACKEND=qwen`. Core still requires
`ffmpeg`/`ffprobe` for validation/conversion. The backend is selected explicitly;
an unavailable Qwen service does not silently fall back to Whisper or cloud ASR.
See [voice](voice.md) for service provisioning, recognition options, status,
and the separate host live-listening path.

The optional Whisper provisioner is [provision-audio-transcription.sh](../scripts/provision-audio-transcription.sh).
It builds a pinned CPU `whisper.cpp` CLI and verifies the multilingual small
model. Runtime relocation uses `CLARA_WHISPER_CLI`, `CLARA_WHISPER_MODEL`,
and `CLARA_WHISPER_MODEL_SHA256`; model name, threads, timeouts, and conversion
paths are defined in [transcription.ts](../src/lib/server/audio/transcription.ts).
The default in that configuration function remains Whisper when the Qwen selector
is absent, so preserve the service environment during deployment.

The immutable meeting profile has different long-form limits and checkpointed
segments; see [meeting recording](android-meeting-recording.md).
[Pipe](pipe.md) explains the Cloudflare trust boundary; authentication here
does not imply box-certificate pinning inside the WebSocket.

## Recovery and verification

Permission denial leaves text chat usable and points to Android Settings only
after a permanent denial. Recorder, storage, playback, duration, size, model,
format, timeout, and transcription failures are surfaced in plain language.
The local note remains available for Retry or Discard whenever Core has not
completed the operation.

Coverage includes recorder-store process recovery, an actual emulator
`MediaRecorder` capture and metadata check, notification actions, preview
controls, durable upload metadata, resumable protocol frames, final-phase UI,
private cache permissions, invalid media and duration rejection, silent audio,
queue bounds, cancellation, retry, model integrity, and Cloudflare acceptance
fixtures. Historical passing runs are recorded in [traceability](android-goals-traceability.md);
this documentation refresh did not rerun Android live acceptance.

## What Clara receives

The user records and adds the note in the Android UI. No Core model tool
starts phone recording. After upload, Clara receives the file reference and
transcript in chat context; use that transcript with its status and provenance.
Host live-listening settings do not control this phone microphone workflow.
