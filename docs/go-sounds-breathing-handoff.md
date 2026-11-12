# Native sounds, breathing and lighting orchestration

M5.6 implementation candidate. **Not yet integrated or deployed.**

TS reference: `386575979ebdded1b19c8724b4ab2f4aa38a8f22`.

## Ownership

- Core's sound handlers own authenticated catalog, recording, preview, playback
  and breathing routes. Catalog saves retain fixed publication plans in the
  existing pending-write mechanism; an applied save refreshes live breathing
  while its original confirmation continues independently.
- The retained execution host composes `sounds.Application` and the existing
  audio host directly. It retains positive catalog/library observations, prepared
  work, physical receipts, defaults, explicit stops, temporary-loop timers and
  response waits across Core replacement. Foreground admission is released before
  the following response sound wakes. Cancellation reaches the original handle.
- `media.Owner` in Core owns archived WAV inventory, generator provenance,
  labels and prepared deletion. Existing settings own preference changes. No
  archive journal, extra physical file bridge or competing metadata owner exists.
  File streams open regular WAVs through the original scoped directory.
- Lighting remains with its existing native application/OpenRGB SDK owner and
  accepted invocation protocol. No TS lighting controller is reintroduced.
- Browser editing and playback keep their actual shared types and syntax helpers.
  Phone display/configuration remains M5.7. External ASR/TTS, OpenRGB and the
  private sample DSP helper retain their existing roles.

The replaced TS sound/breathing integrations, routes and archive facade, playback
notice, sounds worker CLI and its supervisor are removed. Remaining media tests
and identity fixtures use current native APIs.

## Current validation

Focused workstation race checks cover catalog integrity, private dependencies,
real Opus ordering and silence, prepared choices, playback/loop coordination,
expiry, profile isolation, explicit Stop, stale shared settings, queued-response
cancellation, applied publication and refresh repair, archive metadata/deletion
recovery, scoped streams and authenticated recording ranges.

The actual Core process-loss check runs without Node and with controlled
providers/devices. It kills Core during sound decoding, recovers the original
outcome, confirms one decode/playback and temporary-WAV cleanup, and verifies
decoder cancellation and cleanup after native execution-host death. No live
inference, speakers, microphones or lighting are used.

Workstation validation completed across the full runs and affected corrections:
all Go modules passed race checks and vet; 2,612 application tests and 166 browser
tests passed. One existing conditional browser test remained unchanged. The
assembled image suite passed all 79 cases after its setup was moved to the actual
native media API. Two timing assertions passed unchanged in focused reruns; no
deadlines, assertions or skip conditions were relaxed.

Review fixes included preview-field compatibility, regular recording streams
pinned to the observed library, immediate cancellation during slow startup,
original-outcome recovery, and native settings reconciliation without changing
unrelated callback recovery. Commit hooks and release verification remain
separate requirements.

## Release still required

Reconcile current main and concurrent work. Capture the actual predecessor's
retained sound-library observations before replacing Node; fresh loading or old
snapshots cannot substitute for those guards. Coordinate the release slot and
wait for useful work to settle. Preserve original auth/filesystem/calendar
observations, data, custom workflows, configuration and service overrides.

Commit, integrate, push and build the exact production revision. After cutover,
perform one brief read-only revision/artifact, health, sound/breathing/lighting
and served-asset verification, then stop runtime probing. Record actual release
evidence and clean up only this task's artifacts before marking M5.6 complete.
