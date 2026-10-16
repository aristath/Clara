# Outgoing notification storage and migration

Operator reference. Normal Clara usage is documented in [notifications](notifications.md).
The offline converter is only for installations still using the older SQLite
queue; it is not part of sending or reading notifications.

Core owns `users/<user-id>/notifications/` beneath `~/.clara`. This is the queue
of notifications Clara sends to paired Android phones: completed/failed chat
responses, `notify_user`, and automation messages, reviews and errors. Incoming
Android app notifications and Android-local reminders are separate domains.

## Layout and behavior

- `items/<shard>/<id>.json`: one complete notification, including per-device
  delivery acknowledgments. The shard is `floor(id / 1000)`, padded to at least
  four digits: ID 123 is `items/0000/123.json`, ID 1000 is `items/0001/1000.json`.
- `state.json`: next unused numeric ID, internal revision and bounded migration
  receipt. Reserved or deleted IDs are never reused; gaps are valid.
- `operations/<uuid>.json`: complete, short-lived redo records for notification
  writes, acknowledgment batches, expiry deletion and pending history writes.
- `initialized`: initialization/migration completion guard.

JSON files have redundant current `.bak` copies, not historical snapshots. Files
are private (`0600`); new directories are `0700`. There is no growing master
catalog, browser storage or new storage framework. Reads use the authoritative
files and a bounded last-good recovery cache. A rebuildable in-memory view is
invalidated on mutation; phone delivery checks a fresh complete snapshot.

Each record retains the original transport fields: ID, deduplication key, kind,
title/body, destination/entity reference, optional target phone, silent flag,
creation/expiry times, plus its internal revision and a device-key-to-delivery-time
receipt map. Receipts mean the phone handled delivery, not that the user read it.

Behavior remains compatible:

- Queues are user-private. Targeted notifications go only to the selected phone;
  broadcasts remain independently available to eligible phones paired later too.
- Acknowledgment is per device and replay-safe; acknowledging on one phone does
  not consume another phone's copy. At most 200 pending rows are returned in ID
  order. Default expiry remains seven days.
- Deduplicated updates retain the original ID, kind, creation time and receipts,
  while replacing the mutable title/body, route, target, silent flag and expiry.
- Expired notifications and their embedded receipts are removed on queue access.
  This does not erase file-based notification chat history.
- Private chat previews, notification navigation, Android duplicate-post
  suppression, tools and the Pipe wire contracts are unchanged.

## Failure recovery and history

Core is the single writer. Its synchronous mutations serialize overlapping
requests. Do not run additional Core/manual writers against the same queue.
IDs are reserved durably before a complete redo record commits the logical
mutation. Until materialization finishes, the redo record retains all new values
and deletions. Subsequent writes wait, and recovery retries every three seconds
and on access. Both record copies are removed before retiring an expiry operation.
Temporary file failures during phone acknowledgment return a retryable error;
the Pipe write-key layer releases only that unfinished request receipt, allowing
the same request ID to succeed later. Successful replay keeps its original ack.
Creation requires both allocation copies to be readable, since a missing counter
copy may conceal a newer reservation.

`notify_user` reserves a chat message ID and stores the complete history write in
that same redo operation. Replay writes the message idempotently, so interruption
between notification and history saves cannot create duplicate history. The
existing `system_notifications` chat remains the history owner, and autonomy
continues reading its five most recent notifications. Completed-chat queue
failures are retried in the original user context without failing the chat itself.

Damaged files are preserved before repair writes replace them. A valid replica or
last-good memory value can keep an individual record readable. Missing or
ambiguous records never become an authoritative empty queue. If the complete
notification snapshot is unavailable, sync omits only `notifications`; phones
retain their last good snapshot and unrelated entities continue syncing.

Fresh users initialize their file queue before Core creates their first shared
state database. Existing databases require explicit migration. A missing guard or
partially migrated tree is not treated as an empty new installation. Runtime
notification code never queries or modifies the old notification tables. Other
domains continue using `.state.sqlite` normally.

## Offline migration

Run with the deployment's Node runtime and installed dependencies:

```sh
node scripts/migrate-notifications.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-notifications.mjs --root /path/to/clara-data
node scripts/migrate-notifications.mjs --root /path/to/clara-data --verify
```

Discovery includes all user directories, including inactive/internal users, and
configured profiles. Each current `.state.sqlite` and WAL is copied to a private
temporary directory; only that snapshot is opened read-only. Source changes
during copying are detected. SQLite cannot create/modify the originals' SHM/WAL.
A legacy `.sessions.sqlite` without its current state database requires the chat
migration first. No-source profiles receive verified empty initialized queues.
Dry-run creates no destination files; migration preflights every user before
publishing any user's destination.

Verification checks every retained notification, associated receipt, original
expiry, SQLite allocation high-water mark, both copies, inventory and private
permissions. It runs before completion is published. Orphan receipts are counted
and reported; their source data remains in untouched SQLite rather than creating
notifications that no longer exist.

Interrupted migration resumes only over matching destination values. Conflicting
or newer files are preserved and reported. After completion, rerunning migration
preserves the live destination and cannot resurrect expired/deleted records.
Verification is a cutover comparison against the frozen source, not a comparison
to run after ordinary file-backed writes or expiry cleanup.

## Production cutover and rollback

1. Rehearse all three commands locally against a consistent production backup;
   run offline behavior, corruption, interruption, recovery and sync tests.
2. Preserve the current revision, build and effective service unit. Before
   pushing, install a `clara.service` startup condition using an owned
   `.clara-notifications-migration` marker, so the boot updater cannot start an
   unmigrated Core. Reloading systemd leaves the running service alone.
3. Check active chats, tool jobs, queue work and playbooks. Wait for active work
   to finish; do not submit live prompts/GPU jobs or restart model services.
4. Stop Core and manual writers. Preserve private SQLite/WAL/SHM backups for
   every user, configured profile IDs and any existing notification trees.
   Record source hashes after writers stop.
5. Build the intended pushed revision in the Clara toolbox. Run dry-run,
   migration and verification with Core stopped. Verify source hashes remain
   unchanged; retain the startup hold on any failure.
6. Remove only this migration's hold, reload systemd and start Core. Perform one
   focused check of revision/health, migrated queue/receipt/allocation data and
   the notification/sync contract. Use offline fixtures for posting, destructive
   operations and acknowledgment tests. Stop after these checks pass.

Before new file-backed writes, restore the preserved build/revision for rollback
against the untouched source. After new notifications, receipts, expiry cleanup
or history changes, the old notification tables are stale: stop Core and
reconcile newer state before an old-build rollback. Keep all original tables,
rows and backups. No Android release is required by this migration.
