# Android screen recording

Clara can capture a screen recording as an explicit chat attachment. Recording
starts only from **Add to chat → Record screen** and Android owns the consent UI
for every session. Clara cannot reuse an old approval or begin projection from
Core, a background worker, accessibility automation, or a notification.

## Recording lifecycle

Android's system dialog lets the user choose one application or the entire
display. After approval, a foreground service creates exactly one
`MediaProjection`, registers its stop callback, and then creates one virtual
display backed by an H.264 `MediaRecorder` surface. The fixed encoder dimensions
preserve the current display aspect ratio, use even pixel dimensions, and cap
the long edge at 1920 pixels.

The chat composer and private foreground notification both show elapsed time
and expose pause, resume, finish, and discard. Android's own projection indicator
and stop action remain authoritative. If Android ends sharing, Clara finalizes a
recording that is long enough to be valid and states why it stopped; an unusably
short or interrupted capture is deleted.

Each session is capped at 30 minutes and 480 MiB. The recorder captures video
only. It does not silently acquire the microphone or playback-audio authority;
meeting audio is a separate, visible workflow with its own consent boundary.

## Privacy and storage

The platform decides which selected surface is projected. Secure windows,
system redaction, work-profile policy, and content Android withholds are never
bypassed. Clara does not supplement the projection with accessibility content,
screenshots, or another capture path.

Frames are written first to an app-private partial file. Only a cleanly finalized
MP4 is atomically published for review. Process-death remnants, invalid metadata,
expired drafts, oversized files, and incomplete video are deleted rather than
shown as recordings. A finished recording remains private until the user previews
it and taps **Add**. It then enters the existing durable, resumable workspace
upload queue and crosses only the authenticated Cloudflare Pipe into
`Incoming/Android`; it is never a public media-library item.

## What Clara receives

This is a user-operated Android capture workflow, not a Core tool to watch or
record a phone screen. Clara receives only an approved finalized attachment.
It is video-only; do not infer a recorded audio track or claim visibility into
secure content excluded by Android.

## Verification

Pure tests cover bounded encoder dimensions, bit rate selection, atomic
publication, restoration, expiry, interruption cleanup, and invalid captures.
Compose tests cover the attachment entry point and all recording/review actions.
The API 36 device test uses Android's real consent dialog and MediaProjection,
records the emulator display, pauses and resumes the actual encoder, finalizes
the MP4, reads its duration and video dimensions with `MediaMetadataRetriever`,
opens it through the private FileProvider, and stages it through the production
chat upload path.

Run the focused device gate with:

```sh
cd apps/clara-app
./gradlew :ui:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=clara.app.ui.screen.ScreenRecordingServiceInstrumentedTest,clara.app.ui.screen.ScreenRecordingUiInstrumentedTest
```

Android requires fresh user approval for every MediaProjection session and a
foreground service declared with the media-projection type. See Android's
[Media projection guide](https://developer.android.com/media/grow/media-projection)
and [Android 14 projection changes](https://developer.android.com/about/versions/14/behavior-changes-14#media-projection).
