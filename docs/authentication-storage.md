# Authentication storage and migration

Operator reference for persistence, recovery, and conversion of older
installations. For current usage see [profiles and login](users.md).
Do not run a migration as part of ordinary settings or login operations.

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
in `service-auth.json`. Box keys and phone keys are unchanged. Their runtime records are read and written only as JSON, including through
Android acceptance helpers. Other
app database domains remain operational and old security rows remain backups.

The existing browser/Pipe/API contracts, one-year cookie signatures, PIN policy,
lockout duration, device views and revocation cleanup remain unchanged. Tokens
stay out of web device listings and phone synchronization. Login attempts remain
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

## Offline migration

Make a consistent source copy using SQLite's backup API, then rehearse:

```sh
node scripts/migrate-auth.mjs --root /path/to/copied/.clara --dry-run
node scripts/migrate-auth.mjs --root /path/to/copied/.clara
node scripts/migrate-auth.mjs --root /path/to/copied/.clara --verify
```

The command opens `app.sqlite` read-only and preserves valid `auth_secret`,
`auth_attempts`, setting timestamps, complete device rows and the allocation
sequence. Absent source state becomes explicit null/empty state; malformed source
records fail without printing credentials. Neither SQLite rows nor tables are
changed. Dry-run writes nothing and reports only record names, paths and status.

Both destinations are preflighted before writes. An existing primary is preserved,
including newer or damaged data. A backup-only interruption resumes only if the
backup matches the source. Reruns can complete the other destination without
replacing the first. Verification compares both copies of each record to the
actual source values and checks 0600 permissions and the initialization guard.
Verification is for cutover: later legitimate changes will differ from SQLite.

## Deployment and rollback

Follow [operations](operations.md#build-and-activate-an-authorized-release) and the
[device-settings startup-hold procedure](device-settings.md#deployment-order),
using `~/.clara-auth-migration` and `90-auth-migration.conf`. Establish the hold
before pushing, so the boot updater cannot start new code before conversion.

Let active work finish, stop Core and manual auth/pairing writers, and confirm Core
has exited. Keep a private backup of the previous build/revision, effective unit,
consistent `app.sqlite`, and existing security records/guard. Build the intended
revision in the owner toolbox. Run dry-run, conversion and verification with Core
stopped; compare SQLite/database-WAL hashes to confirm migration did not change them.
Only then remove the hold, reload systemd and start Core. Leave model services alone.

Perform one focused check of revision, service/health, a cookie already valid
before conversion, public auth state, Connect/device API and UI, preserved pairing
credentials, and served web artifact. Existing phone reconnects prove the live
possession-proof path when a phone is connected. Test failure/lockout/revocation
scenarios locally, not against real production access. No prompts/GPU jobs are needed.

If conversion fails, retain the hold and original data while resolving that failure.
A rollback must account for any newer JSON changes: old code reads retained SQLite
state, so it can otherwise restore stale lockouts/revocations. Never replace the
whole database over unrelated new work or update its security rows as part of this
migration. Preserve current JSON state and prefer fixing forward after new writes.
