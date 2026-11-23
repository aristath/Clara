# Sounds

The Go package owns sound catalogs, sequence resolution, preparation and positive
profile/library observations. The consuming audio application's domain handlers
own authenticated routes, settings reconciliation and retained publication plans.
Its execution host coordinates foreground sound/speech, default breathing,
temporary-loop expiry, cancellation and shutdown through the audio host.
The application's tool dispatcher owns inline SFX syntax and dispatch.
These libraries remain authoritative here; the audio app vendors them with its
`scripts/update-vendor.sh`.

The existing `users/<id>/sound-library.json` version-1 catalog, bundled Opus IDs,
SHA-256 revisions, sound-cache manifests and saved breathing audio paths remain.
There is no new database, index, record wrapper, history, backup or service.
Filesystem mechanics use `../storage`; archived-media metadata stays with its
existing `media.Owner` in the application. Archived labels and deletions use its
scoped directory guards and the application's existing pending mutations; there
is no archive store or second physical-effect bridge inside sounds.

One request inventories the recordings once. Label edits, preset validation,
preview, path authorization, sequence expansion and loop manifests share that
snapshot. Browser editing retains token presentation and obtains graph feedback
from the native validation endpoint, without expanding sequences or choosing
recordings. Server callers use the same native owner. Private preset components remain usable through published
presets without becoming directly callable.

A catalog save prepares fixed JSON and its original revision before publication.
Newer edits and changed inventories are rejected without replacement. Already
published writes are confirmed rather than rewritten after a lost reply. The
application retains observed profile/library directory identities across its
replacement; unavailable data cannot become fresh defaults. Unknown persisted metadata survives
normal edits. Malformed records remain untouched and report repair diagnostics.
An applied save whose final flush failed refreshes live default breathing before
reporting the saving error; confirmation retries without replaying the catalog.

Rendering freezes the catalog and a random seed before preparation. Expansion is
incremental, so heavily repeated nested presets cannot allocate an exponential
playback list. Retrying a disconnected worker retains the same choices and takes.
FFmpeg decodes mono 48-kHz signed
16-bit PCM; Go composes the existing WAV/timeline and enforces the existing
three-minute foreground window before allocating pauses. Timeline metadata is
also bounded by the foreground audio buffer budget. Cancellation stops the
decoder, and parent death stops its subprocess. Independent requests remain usable
while decoding is pending. Preview returns audio; host playback uses a private
native temporary WAV which the application releases after playback or cancellation.
Loop preparation writes the existing sample-only manifests, including all private
branches, without decoding audio or running inference.

The audio application imports this package directly (vendored). Run
`go test -race ./...` from this directory for package checks. Current coverage
includes private loop dependencies, catalog conflicts, missing/replaced storage,
publication repair, fixed random choices, real Opus sample ordering and silent
pauses, and native artifact cleanup. The application's domain tests cover
authenticated sound routes, preview, settings, temporary-loop replacement and
expiry, profile isolation, explicit Stop, foreground interruption, context
visibility and archive deletion with controlled devices and Node absent.
