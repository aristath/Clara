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
other chat attachments. The authenticated, identity-pinned Clara Pipe transfers
it through the paired v4 Cloudflare endpoint; there is no LAN fallback or second route. The
upload is resumable by stable ID and SHA-256. The composer distinguishes byte
transfer from **Transcribing on Clara…**, and Cancel interrupts active box-side
inference instead of waiting behind it.

Core accepts the transcription request only for a verified workspace audio
upload no larger than 64 MiB. It probes duration with `ffprobe`, converts the
input to 16 kHz mono PCM with `ffmpeg`, and runs a pinned multilingual
`whisper.cpp` model locally on Clara's CPU. The file remains in private upload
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

Transcripts are cached privately by the audio SHA-256 and verified model
SHA-256 under Clara's edge data. The directory is mode `0700` and cache files
are mode `0600`. Cached values are schema- and bounds-checked before reuse.
Only one transcription runs at once, the bounded queue rejects excess work,
subprocess output is bounded, and conversion/inference have hard timeouts.

## Box runtime

Provision or verify the pinned CPU runtime as the Clara service owner in Core's
toolbox environment:

```sh
podman exec --user aristath --env HOME=/var/home/aristath \
  -w /var/home/aristath/clara clara \
  ./scripts/provision-audio-transcription.sh
```

The script pins `whisper.cpp` v1.8.1 commit
`a91dd3be72f70dd1b3cb6e252f35fa17b93f596c`, builds only the CPU CLI, downloads
the multilingual `ggml-small.bin`, and verifies SHA-256
`1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b` before
publication. Core's health and diagnostics responses report whether the CLI and
verified model are ready.

The runtime can be relocated through `CLARA_WHISPER_CLI`,
`CLARA_WHISPER_MODEL`, and `CLARA_WHISPER_MODEL_SHA256`. Model display name,
CPU threads, conversion timeout, transcription timeout, `ffmpeg`, and `ffprobe`
paths are configurable through the corresponding `CLARA_WHISPER_*` and
`CLARA_AUDIO_*` environment variables implemented in
`src/lib/server/audio/transcription.ts`. No cloud fallback exists.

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
queue bounds, cancellation, retry, model integrity, and live Cloudflare acceptance
against Clara.
