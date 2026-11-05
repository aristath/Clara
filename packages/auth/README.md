# Authentication

Go owns browser credential initialization, user-profile discovery and persistence,
PIN hashing and verification, login attempts and lockouts, and paired-device
registration, credential rotation, revocation and metadata. Go also owns mobile
pairing grants, P-256 challenges/proofs, browser handoffs, device-cookie signing
and verification. TypeScript retains HTTP/cookie writes, request context and
identity initialization.

Core carries opaque pairing/challenge/handoff snapshots in process memory;
native auth decides their transitions and expiry. Worker replacement retains
these temporary grants, while a Core restart discards them. Consumption is
returned even on rejected proofs. New handoffs become available only after the
associated device update is applied. Background publication retries cannot
restore consumed grants or replace newer challenges. Notification callers use
native derived device bindings instead of requesting signing secrets.

All filesystem operations use `../storage`. Authentication records retain their
existing JSON formats, revisions, private modes and server-only credentials.
Profile saves retain existing permissions and authorized symlink targets while
publishing complete files atomically. See
[authentication storage](../../docs/authentication-storage.md) for operator recovery.

`cmd/auth` serves newline-delimited requests through Core's shared Go bridge.
Domain operations prepare exact record changes before publication. Core retains
that plan through worker failure, so a retry confirms an already published result
without counting attempts, allocating IDs or rotating credentials again. Plans
are bound to their shared root and compare the original record before writing;
equivalent JSON formatting is accepted, while competing edits require repair.
Core carries shared directory identity and known-record state through worker
restarts, refusing replacement trees or empty-state resets during outages.
Core serializes retained writes per record and retries transient publication and
flush failures without blocking healthy reads or independent records. The native
process serializes requests; Core remains the single writer.

A lost configured profile file must not enable the default PIN. On the first
successful read of an existing `users.json`, or before its first publication,
`users.initialized` records that configured profiles are expected. A missing file
then requires restoration; no credential is regenerated.

Run `npm run auth:build` and `npm run auth:check` from the repository root.
Tests replay record operations and mobile flows captured from the actual
TypeScript predecessors, including compressed/hybrid P-256 key representations,
token consumption, expiry, cookies and binding values. Additional
fault tests cover interruption, pre/post-publication failures, conflicts,
credential preservation, missing records, numeric boundaries and symlinks.
