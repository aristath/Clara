# Android attachments and sharing

Clara accepts user-selected images, video, audio, and documents in chat without
requesting broad access to the phone's media library. The composer's single
attachment button opens a compact source sheet; Choose files uses Android's
system document picker, which grants Clara access only to the files the user
selects. Up to 16 distinct files can be selected in one picker action. Photo,
document, QR, and OCR behavior is defined in
[Android capture](android-capture.md).

Voice recording, playback, cancellation, box-side transcription, privacy, and
recovery are specified in [Android voice notes](android-voice-notes.md).
Long-form checkpointing, visible recording state, review, and time-indexed
transcription are specified in
[Android meeting recording](android-meeting-recording.md).
Persistent browsing and editing of explicitly selected directory trees is
specified in [Android phone folders](android-phone-folders.md).

Android's share sheet is a second entry point for the same workflow. Shared
text, links, one file, or several files open a new Clara chat. `content://`
streams are copied immediately into Clara's durable private staging area so the
draft survives navigation, process death, a lost Cloudflare circuit, and a compatible
application upgrade. File-provider grants are not treated as durable storage.

Images are uploaded to Clara's existing asset store and become native image
parts in the message. Video, audio, and documents are uploaded to a unique
`@/Incoming/Android/<upload-id>/` path in Clara Files and become clearly labeled
attachment context. This preserves Clara's existing Files and chat models
instead of creating a separate Android-only media store.
When Core builds a model request, video and GIF attachments from Android and the
web become native temporal visual inputs for compatible local inference backends. Other file
types remain explicit `@/` references with MIME type and size metadata so Clara
can inspect them with the relevant tools.

All file bytes use the authenticated paired Pipe through Cloudflare. There is no LAN
fallback, Google transport, or second connection path. Uploads are resumable and identified by a stable
upload ID. The app retains a failed or interrupted staged upload and exposes
retry and discard controls. Successful staging is removed only after Core has
acknowledged the upload and the resulting image or file reference has been
added to the durable chat draft.

Selected and shared content is untrusted input. Filenames are sanitized,
workspace paths are generated rather than accepted from the sending app, MIME
types are validated, duplicate stream URIs are removed, and streams are copied
with size limits. Image assets are limited to 32 MiB; other incoming files are
limited to 512 MiB. Unreadable, invalid, or oversized selections fail
individually without discarding the other selected files.

## What Clara receives

File selection, sharing, capture, and transfer are initiated in the Android UI,
not by a model tool that enumerates the phone's library. Clara receives only the
attached images and explicit file-context references. Use returned `@/` paths
with the appropriate file/media tool; do not treat `content://` URIs as Core paths.
