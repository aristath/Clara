# Authentication storage

Operator reference for persistence and recovery. For current usage see [profiles and login](users.md).

Device-wide security state lives under `~/.clara/shared/`:

- `auth.json` contains the unchanged cookie-signing secret, per-user login attempts,
  lockouts, and their timestamps. A null secret represents explicitly migrated
  initial state; first cookie creation initializes it once.
- `paired-devices.json` contains the original device rows, including credentials,
  ownership, revocations, IDs and connection metadata. `nextId` preserves the
  allocation high-water mark, including IDs of deleted rows.
- `security.initialized` is an empty-state guard, not a credential store. Its
  presence prevents lost security files from being mistaken for a fresh install.

User profiles/PIN hashes remain in `users.json`; the trusted service token remains
in `service-auth.json`. The device registry stores paired web-wrapper identities and server-only session signing secrets.

Desktop browser cookies, PIN policy and lockout behavior remain independent. Wrapper cookies last one hour and are validated against device revocation on every request. Server-only secrets stay out of device listings, QR payloads and browser JavaScript. Login attempts remain
isolated by user; devices retain their original user binding.

## Publication and recovery

Security updates execute synchronously in the owning Core process. The existing
atomic-file helper publishes flushed, private (0600) files in real directories.
Each record has an internal monotonically increasing `revision`. External edits
are read on the next operation; retain the record structure and revision. There
is no watcher, browser storage or persistent search index.

Each record has one canonical JSON file. Reads validate that file on every
operation. Missing or malformed existing security state rejects the affected
operation; it never regenerates credentials or silently undoes revocations.
Other security records and trusted service requests remain independent.

Failures before atomic publication leave the previous state unchanged. A failure
in the directory flush after publication leaves the visible update applied, so
revocation cleanup and login accounting can finish. A credential-free warning
reports the flush failure. Reads never modify malformed files.

A fresh installation with no security records or initialization guard creates
both records and the guard. Partial initialization must be repaired explicitly.
