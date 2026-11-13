# Authentication

Go owns browser credential initialization, user-profile discovery and persistence,
PIN hashing and verification, login attempts and lockouts, and paired-device
registration, credential rotation, revocation and metadata. Go also owns mobile
pairing grants, P-256 challenges/proofs, browser handoffs, device-cookie signing
and verification. The Go application owns HTTP authentication, browser cookies,
service/profile selection and trusted request context. The native application initializes identity and coordinates notification and
tunnel effects through their existing owners.

The long-lived Go `Owner` carries pairing/challenge/handoff snapshots in memory;
native auth decides their transitions and expiry. Replacing an IO adapter retains
these temporary grants; restarting the authentication owner discards them. Consumption is
returned even on rejected proofs. New handoffs become available only after the
associated device update is applied. Background publication retries cannot
restore consumed grants or replace newer challenges. Notification callers use
native derived device bindings instead of requesting signing secrets.

All filesystem operations use `../storage`. Authentication records retain their
existing JSON formats, revisions, private modes and server-only credentials.
Profile saves retain existing permissions and authorized symlink targets while
publishing complete files atomically. See
[authentication storage](../../docs/authentication-storage.md) for operator recovery.

Core composes `Owner` directly. It serializes prepared publications per record
and retries transient publication/flush failures without blocking unrelated
records. Plans compare the original record before writing; equivalent JSON
formatting is accepted, while competing edits require repair. Lost replies do
not repeat login accounting, ID allocation or credential rotation.

Native notification consumers consult the same owner over `~/.clara/core.sock`.
The private API exposes required reads and opaque observations; it never exports
signing secrets or prepared write plans. No consumer initializes another
authentication store. The obsolete standalone authentication worker is removed;
application fixtures run the actual Go Core with a disposable native executor.

A lost configured profile file must not enable the default PIN. On the first
successful read of an existing `users.json`, or before its first publication,
`users.initialized` records that configured profiles are expected. A missing file
then requires restoration; no credential is regenerated.

Run `npm run auth:check` from the repository root. Native checks cover profiles,
mobile proof representations, token consumption, expiry, cookies and bindings.
Fault checks cover interrupted publication, conflicts, credential preservation,
missing records, numeric boundaries and symlinks.
