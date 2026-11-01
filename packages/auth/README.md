# Authentication

Go owns browser credential initialization, user-profile discovery and persistence,
PIN hashing and verification, login attempts and lockouts, and paired-device
registration, credential rotation, revocation and metadata. TypeScript retains
HTTP/cookies, request context, mobile challenges and identity initialization.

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
Tests replay 41 operations and their persisted snapshots captured from the
TypeScript predecessor, plus profile parsing/ordering boundaries. Additional
fault tests cover interruption, pre/post-publication failures, conflicts,
credential preservation, missing records, numeric boundaries and symlinks.
