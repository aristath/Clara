# Android meeting recording

Clara's Android app can record and transcribe a meeting as an explicit chat
attachment. This is a separate workflow from short voice notes: it has its own
long-form limits, durable checkpoints, review state, and box-side transcription
profile.

## Consent and visible state

Recording begins only from **Add to chat → Record meeting**. Before requesting
Android's microphone permission, Clara asks for a meeting title and states that
it records microphone audio only and that everyone should agree. There is no
remote, scheduled, or background start path.

While recording, a microphone foreground service and private ongoing
notification continuously show the title, elapsed time, and pause, resume,
finish, and discard controls. Clara does not request audio focus, so starting a
meeting recording does not deliberately interrupt a call, conference, or media
application. Voice-note, meeting, and screen capture drafts are mutually
exclusive.

## Durability and limits

Meetings are AAC mono audio in an M4A container at 48 kHz and 64 kbit/s. A
recording is bounded to six hours and 256 MiB. Every 15 minutes—and whenever the
user pauses—the foreground service closes a valid private checkpoint. A process
interruption can therefore lose only the unfinished checkpoint. On the next
visible app launch, Clara discards the incomplete fragment, joins all completed
checkpoints without decoding them, and returns the meeting to review.

Checkpoint metadata and files live only in app-private storage. Metadata writes
and the final publication are atomic. Invalid, empty, undersized, oversized,
future-dated, corrupt, and older-than-seven-days drafts are rejected. Discarding
a recording removes both completed and incomplete private material, including
during finalization.

## Review, upload, and transcription

After finalization, the composer provides title editing, playback, seeking,
duration, size, discard, and **Transcribe & add**. The reviewed filename is used
for the durable Clara Files entry. Upload uses the resumable authenticated Cloudflare
file protocol with `chatContextSource: android_meeting_recording`,
`transcribeAudio: true`, and the immutable `meeting` transcription profile.

Clara's box is authoritative. Recordings use the selected Core recognition
backend; current deployment chooses CPU Qwen3-ASR through `CLARA_ASR_BACKEND=qwen`.
See [voice-note runtime](android-voice-notes.md#box-runtime) for configuration
and explicit Whisper development support. It verifies the full upload before processing,
transcribes locally in bounded 15-minute chunks, checkpoints completed chunk
transcripts, and publishes the audio file only after transcription succeeds.
The chat context contains the durable `@/` file path and ordered
`[start–end] text` transcript segments. A retry retains the same upload ID,
bytes, filename, and transcription profile. Audio and transcripts are not sent
to a cloud speech service.

## What Clara receives

This is a user-operated Android attachment workflow; there is no Core model
tool to begin a meeting recording remotely. Clara receives the approved file
reference and ordered transcript after upload/transcription. Treat the transcript
as recorded content, and distinguish it from a complete speaker-attributed
meeting account or proof of participant identity.

## Verification

Local tests cover title and filename normalization, bounds, one-draft
enforcement, checkpoint restoration, partial-fragment rejection, atomic
publication, rename, expiry, timestamp formatting, meeting-specific errors, and
durable upload metadata. API 36 device tests use the real `MediaRecorder`,
pause into a completed checkpoint, resume into another, join the M4A segments,
inspect the resulting media, read it through the private `FileProvider`, stage
the meeting transcription profile, and recover a checkpoint after service
interruption. Compose device tests cover consent, visible active controls,
finalization, review, rename, playback, and the explicit attachment entry point.

Run the full Android gate with:

```bash
cd apps/clara-app
JAVA_HOME=/home/aristath/tools/jdk21 \
ANDROID_HOME=/home/aristath/Android/Sdk \
./gradlew test lint connectedDebugAndroidTest
```
