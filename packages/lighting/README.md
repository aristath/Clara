# Lighting

Go owns lighting validation, animation compilation, frame sampling, saved programs,
the OpenRGB transport, and the single physical playback controller. Core retains
tool schemas and receipts, generic argument normalization, and the supervised
bridge/lifecycle adapter. No frame rendering or per-frame bridge traffic remains
in TypeScript.

`builtins.json` and `types.json` are the canonical effect definitions and supported
types. Saved definitions keep the existing unwrapped animation JSON and paths in
`~/.clara/lighting/animations/`. Filesystem mechanics use `../storage`.

The library isolates damaged/special records and reports their filenames and repair
diagnostics. A damaged or observed missing override cannot silently become its
built-in counterpart. Core retains observed directory identities and filenames
through worker replacement; unavailable storage cannot become fresh defaults or
authorize replacement. An initially missing, unobserved directory still exposes
the built-ins. Saves retain their original bytes and fixed replacement; replay
confirms an applied publication and never overwrites a newer edit. File and final
directory-flush failures remain distinct. Saves do not change physical playback.

The native worker compiles a command before replacing accepted work, prepares the
SDK connection/current frame, then commits the immutable program. Core retains
that prepared identity and original monotonic timeline through transport loss.
One pending completion request observes each accepted animation; after worker loss
it resumes that same plan, while command ordering prevents superseded work from
returning. A kernel-held abstract Unix socket acts only as a writer mutex across
overlapping workers, with no filesystem artifact or additional service.

Native rendering samples an absolute monotonic timeline at approximately 20 fps,
skips unchanged frames, preserves the unaffected fan, and verifies first/final SDK
frames. Cancellation ends startup until acceptance; stop and replacement close
the old connection before subsequent rendering. SDK errors end playback and remain
visible in status. Core shutdown stops rendering and holds the last frame; a fresh
Core instance does not restore playback or connect to hardware unsolicited.

The existing protocol-3 negotiation, controller/header identity and 24-LED mapping
remain. Readback reports commanded SDK state, not optical verification.

Build with `npm run lighting:build`; check with `npm run lighting:check`.
`testdata/predecessor.json` captures 981 TypeScript cases and exact library bytes
at `9ec65215`; protocol descriptors were captured separately. Tests cover native
race checks, real temporary-file failures/replay, fragmented fake-SDK traffic,
startup cancellation, lost replies, overlapping writers, actual worker death,
tools, and shutdown. Hardware is not used by automated tests.
