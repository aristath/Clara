# Lighting

The retained Go execution host composes `Application`, `Library` and `Controller`
directly. They own validation, animation compilation, saved programs, OpenRGB
transport, playback, cancellation and shutdown. Core owns tool schemas, argument
normalization and canonical invocation receipts. There is no Node lighting host,
stdio worker, completion observer or per-frame bridge.

`builtins.json` and `types.json` remain the canonical effect definitions and types.
Saved programs keep their existing JSON and `~/.clara/lighting/animations/` paths.
Filesystem operations use `../storage`. Damaged or observed missing overrides
remain repair diagnostics; missing or replaced storage cannot become fresh
state. An initially missing, unobserved library still exposes built-ins. Accepted
saves retry their original prepared bytes and preserve newer external edits.

Validation precedes replacement. Commands retain their invocation order, while
status and library reads remain available during blocked hardware startup.
Cancellation stops startup until acceptance; accepted playback survives caller
cancellation and Core replacement. An explicit stop holds the last frame. The
execution host shuts down rendering before releasing its physical ownership.
A fresh execution host does not restore playback or connect unsolicited.

The renderer samples the original monotonic timeline at approximately 20 fps,
skips unchanged frames, preserves the unaffected fan and verifies first/final
frames. SDK errors stop playback and remain visible in status. A kernel-held
abstract Unix socket prevents overlapping hardware writers without another
service or filesystem artifact. Protocol-3 negotiation and the existing
controller/header identity and 24-LED mapping remain unchanged. Readback verifies
commanded SDK state, not optical output.

Build through `npm run core:build`; check with `npm run lighting:check`.
`testdata/predecessor.json` retains 981 TypeScript expectations and exact library
bytes at `9ec65215`; protocol descriptors were captured separately. Native tests
cover fragmented SDK packets, publication faults, positive storage guards,
command ordering, cancellation, overlapping writers and tools. Core tests use the
actual customized LED playbook with Node unavailable and preserve both a single
static write and a running heartbeat's original timeline through Core replacement.
Automated checks use disposable files and local SDK peers, never hardware.
