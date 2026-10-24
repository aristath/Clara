# Authentication storage

Operator reference for persistence and recovery. For current usage see [profiles and login](users.md).

Device-wide security state lives under `~/.clara/shared/`:

- `auth.json` contains the unchanged cookie-signing secret, per-user login attempts,
  lockouts, and their timestamps. A null secret represents explicitly migrated
  initial state; first cookie creation initializes it once.
- `paired-devices.json` contains the original device rows, including credentials,
  ownership, revocations, IDs and connection metadata. `nextId` preserves SQLite's
  allocation high-water mark, including IDs of deleted rows.
- `security.initialized` is an empty-state guard, not a credential store. Its
  presence prevents lost security files from being mistaken for a fresh install.

User profiles/PIN hashes remain in `users.json`; the trusted service token remains
in `service-auth.json`. The device registry stores paired web-wrapper identities and server-only session signing secrets. Existing source backups remain untouched.

Desktop browser cookies, PIN policy and lockout behavior remain independent. Wrapper cookies last one hour and are validated against device revocation on every request. Server-only secrets stay out of device listings, QR payloads and browser JavaScript. Login attempts remain
isolated by user; devices retain their original user binding.

## Publication and recovery

Security updates execute synchronously in the owning Core process. The existing
atomic-file helper publishes flushed, private (0600) files in real directories.
Each record has an internal monotonically increasing `revision`. External edits
are read on the next operation; retain the record structure and revision. There
is no watcher, browser storage or persistent search index.

Unlike ordinary history backups, each `.bak` holds the CURRENT security record.
The recovery copy is published first, then the primary. If interrupted between
them, a higher-revision backup wins over the valid older primary, including after
restart. A completed revocation or lockout is therefore present in both copies.
Failures before publication leave state unchanged and reject the affected update.
After publication, the visible update remains applied and the operation completes,
allowing revocation cleanup and login accounting to finish. A credential-free
warning reports the incomplete redundant save; the next update retries both copies.

Each operation retries the primary. If it becomes unreadable, the process can
retain its last observed state (or a newer published backup). Explicit updates
preserve damaged regular files as private `*.damaged` hard links before repairing.
Reads never overwrite damaged files or mint replacement credentials.

After a cold restart, an unreadable copy leaves the remaining copy ambiguous: it
could be older than an interrupted update or external edit. The affected
operation is rejected instead of silently undoing a revocation/lockout. Other
security records, public routes, and trusted service requests remain available.
Restore the verified current record with Core stopped, retaining damaged files;
then the next operation retries normally. This restriction avoids a stale backup
becoming an authorization bypass. Valid newer-backup/older-primary interruptions
recover automatically. A fresh installation with no security records or guard
initializes both records and the guard; partial initialization is retained for
explicit recovery rather than guessed empty.
