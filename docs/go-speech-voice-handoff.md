# Native speech and voice application

M5.5 is complete. Runtime `fbaa3a8c2fcc468918d404bf6526e2873234b465` was
integrated, pushed, built and verified on `clara.local` on 2026-11-11.

TS reference: `004db8c191f0c73fe74cd767a14600af7129b992`.

## Owners and retained boundaries

- Go Core owns speech tool policy, references, recipes, clip batches, publication,
  authenticated recording/playback/device/replay routes and health assembly.
- The retained Go execution process embeds `audio-transcription/host.Server`.
  It owns capture, playback, ASR/TTS transport, streamed PCM/Opus, meters and the
  existing physical leases. It retains accepted outcomes until acknowledged.
- Go Core reconciles visible-chat listening and submits canonical voice commands.
  Focus leases, client sequences and unacknowledged original utterances survive
  Core replacement in the same retained execution lifetime.
- Browser speech streams and phone PCM travel directly from that native owner.
  Remaining display callers pass preparation/playback data. M5.7 still owns
  other phone configuration, attention, gallery and mobile integration.
- M5.6 still owns default/temporary breathing choices and sound application
  orchestration. Its existing adapters address the same native audio owner.
  Boolean playback notices retain the current breathing consumer; physical
  pause/resume and playback work with Node unavailable.

There is no audio worker CLI, Node audio supervisor, Node PCM pipe, competing
listener or second microphone/playback lease authority. Browser buffering and
the shared types actually used by browser/display callers remain.

## Recovery and lifecycle

Speech batches retain each completed clip before preparing another. Recipes and
clone prompts use the existing media owner and canonical formats. Embedded chat
speech keeps its words and delivery settings without persisting generated audio.
Repair never regenerates completed passages or automatically repeats playback.

Recording publication uses the original native capture and a stable media ID.
The retained executor keeps the WAV while Core or storage repairs. Publication
can recover its original saved asset after the producer file disappears.
Explicitly deleted publication is authoritative and cannot resurrect a recording.
Recognition failure leaves the saved recording available for explicit retry.

The existing pending-write and physical-invocation receipts carry audio work.
Remaining private callers keep their verified Unix consumer identity through
Core replacement. A lost terminal reply reads the retained original outcome;
it cannot submit different preparation data under the same invocation. An
outcome already retained by Core remains useful if its old executor is replaced.

Voice deliveries are observations until acknowledged. They retain their original
profile, chat, client, mode, utterance ID and microphone alternatives. Unknown
authorization/storage retains the delivery; an explicitly stale target is
discarded without redirecting it. Canonical `voice:<utterance>` append identities
prevent duplicate messages and replies after lost acknowledgements. Utterances
received while an old reply cancels append immediately and share one next reply.

Core-only replacement detaches from physical work. Full-owner quiescence stops
new utterances, waits for accepted recognition, then transfers or settles native
deliveries. An unresolved delivery prevents successful handoff. Admission pauses
still permit an existing owner's focus heartbeat and release. Native capture
requires a live lease and never resumes solely from persisted chat preferences.

Shared native meter windows feed bounded latest-value subscriptions. SSE and
WebSocket readers receive the same peaks without resetting each other's meters.
Client abort releases its subscription. Failed binary streams abort framing
rather than presenting truncated audio as a successful response.

## Current behavioral evidence

Controlled native checks cover speech modes/controls, batches/partial completion,
clone ownership and reference WAVs, recipe publication before playback, explicit
stop, saved routing/volume, recording publication repair, source authorization,
transcription options/segments, focus/profile/privacy isolation, shared meters,
phone PCM and cancellation/coalescing of spoken commands.

`TestNativeAudioRetainsAcceptedResultThroughCoreLossAndLostReplyWithoutNode`
kills the actual Core process during an accepted local speech request. Its
retained executor returns the original result after replacement and after a lost
terminal reply, with one provider submission and no Node executable available.
All providers and devices in automated checks are controlled; no live inference
or production microphones, speakers or lighting are used.

The workstation checks passed across full runs and affected corrections: native
race/vet checks for every Go module, filesystem checks, 2,689 current application
checks, application/shared TypeScript checks, lint and documentation checks.
Browser validation passed 166 checks (one pre-existing fixture skip). Meaningful
speech/display assertions moved to native tests before their TS wrappers were
removed. Corrected affected checks include their cancellation and late-result
behavior; no source skips or relaxed deadlines were added.

Implementation commit `4152f0f5` and integration commit `fbaa3a8c` passed the normal
format, lint, type, documentation and production-build hooks. Four reviews were
clear on unchanged integrated tree `ae1cd280a2f771ebaba45aefd0079234a3dedb52`:
TS functionality, isolated correctness/recovery, holistic integration and
simplification. This includes committed video changes through `0366a00a` and
image changes through `d32ea4cf`; their affected integration checks passed.

## Production release

The committed runtime was built and activated after accepted work settled.
Original opaque filesystem/domain observations and authentication guards were
restored before Core startup. Customized workflows, device settings, service
overrides and independent services were preserved.

One brief final verification passed for the exact loaded Core/execution artifacts,
remaining Node helper, authenticated health, reopened chat admission and served
shell/client assets. Native audio was initialized with zero active operations and
streams; the retired audio worker process and binary were absent. Authenticated
device/listener reads verified availability. No inference, recording or playback
was triggered. Runtime probing stopped after success.
