# Incoming Android notification storage

Captured Android notifications belong to each user's server-owned
`phone-notifications/` directory. Clara's outgoing `notifications/` queue remains
separate. Android's notification listener, encrypted outbox, local storage,
confirmation UI and platform actions are unchanged.

## Records and queries

A small `catalog.json` records known devices. Each safely hashed device directory
contains preferences, collection counts, and independently addressable `items/`,
`events/` and `commands/` records. Records are distributed across ID-hash folders;
there is no growing history document or flat directory of every notification.

Each record has small `meta.json` and `body.json` copies. Notification metadata
contains the searchable text and filter/order fields. Full snapshots, lifecycle
payloads, command reply text and command results remain in bodies. Search filters
and ranks metadata before opening only returned snapshots. Pending-command polling
opens the relevant command and notification bodies. Derived indexes are maintained
in memory as changes commit and rebuilt from authoritative files after restart.

Notification identities, original posting time, current platform-target payload,
removal details and lifecycle ordering are preserved. SQLite's ASCII case folding
for literal text searches and existing filter/limit semantics remain unchanged.
Internal insertion order preserves stable ordering for equal timestamps.

A separate allocation record preserves the lifecycle event high-water mark,
including IDs whose old rows were already pruned. Reservations can leave harmless
gaps after interruption; accepted IDs are never reused.

## Durability and privacy

The supported deployment is one Core writer in the same Linux PID namespace.
Writer ownership records PID and process-start identity; a second live writer is
rejected and a dead owner is reclaimed. Stores resolve the explicit/current user.
No browser storage or notification SQL fallback is involved.

Checksummed primary and `.bak` copies use the existing atomic-write helpers.
Short-lived redo records retain previous readable values while multi-record
changes are being saved. A committed phase precedes cleanup. Restart recovers
pending work; temporary failures retry after three seconds while retaining the
original operation and result. Known pending work on one device does not prevent
unrelated device changes. Unknown damaged recovery identities defer unsafe work;
other users remain independent.

Per-device counts detect missing record directories, and the device catalog
prevents a missing device directory from becoming empty history. Unreadable
payloads remain errors until a valid copy or recovery operation restores them.
Command save, completion, expiry and cancellation publish `phoneCommands` sync
hints after durable commit. A failed read never publishes an empty command list.

Pipe writes commit their original acknowledgement with the file mutation before
saving the existing SQL write receipt. Replays recover the file result after a SQL
receipt failure instead of appending another lifecycle event or repeating a
removal. Historical SQL pending receipts without file proof remain uncertain and
retryable.

A notification-history purge commits a cleanup receipt first. Automation cleanup
then saves its own original result before the notification receipt is finalized.
Restart and replay finish that work without losing the original deletion counts.
General phone commands, unrelated audit and SQL receipt storage keep their owners.

Existing retention removes inactive notifications outside the configured period;
active notifications remain available. Deleting a notification also deletes its
lifecycle records and associated notification actions. Privacy cleanup retires
primary, backup and damaged content, and clears the derived index entries.
Device revocation saves an intent before changing the paired-device registry;
background recovery purges only after registry revocation is proven. Other
phones' histories and pending confirmations remain intact.

Action requests retain existing validation, exact target/arguments, local
confirmation, deduplication and expiry. Core never treats a queued action as
executed. Android still validates the current platform target before execution.
Pending decisions survive a normal Core restart.

## Migration

Use the deployment-supported Node runtime and installed dependencies:

```sh
node scripts/migrate-phone-notifications.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-phone-notifications.mjs --root /path/to/clara-data
node scripts/migrate-phone-notifications.mjs --root /path/to/clara-data --verify
```

All real user directories are discovered, including retained/internal users. The
migration copies database/WAL/SHM files privately with stable source signatures;
SQLite opens only those private copies. The four source tables and event sequence
are preserved without pruning or changing original data. Orphans, inconsistent
identities, incomplete schemas and unexpectedly missing sources are reported.

Every source and destination is preflighted before any user is published. Matching
interrupted migrations can resume. Conflicting, damaged or newer destinations are
preserved for reconciliation. Both record copies verify before initialization is
published. `--verify` validates the initial cutover; it must not overwrite current
runtime files from their now-stale SQL backup.

## Deployment and rollback

Rehearse against a consistent production backup on the workstation. Preserve the
old revision/build, web assets, effective service configuration, source DB/WAL/SHM,
existing destinations and migration reports. Install a temporary boot-deployment
hold before pushing a revision that requires migration.

Wait for actual active chats, jobs, playbooks and automation execution to finish.
Keep pending phone confirmations and long-lived decisions. Stop relevant writers,
take the final backup and source hashes after shutdown, build the pushed revision,
run migration and verification, and compare original source bytes before restart.

Remove the temporary hold and start Core. Perform one focused read-only check of
revision, health, notification storage and read contracts, phone sync, tool
registration and served assets. Keep provider actions and mutation/recovery
qualification offline. Once Core is running, unrelated phone SQLite writes may
change database bytes; compare the legacy notification-domain rows and sequence.

Before new file writes, rollback can restore the old build/revision and service
configuration while preserving the destination for diagnosis. After new file
writes, SQL is stale: stop writers and reconcile notification history, action
outcomes, settings and privacy cleanup before restoring old authority. Never
silently replace newer file state with the old database.
