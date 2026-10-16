# File-backed tool jobs and migration

This is an operator reference for persistence and a one-time SQLite cutover.
Clara observes and controls jobs through [the job tools](tool-jobs.md); routine
tool use does not require editing these files or rerunning a migration.

Core owns `users/<user-id>/tool-jobs/` beneath the normal Clara data root.
This includes generic jobs and their failure/resume delivery events, workflow
iteration checkpoints, and comic-strip checkpoints. Playbook execution, its
work queue, and unrelated phone/automation data keep their existing owners.

## Layout and ownership

- `items/<first-two-ID-characters>/<job-id>/meta.json`: scheduling, ownership,
  call identity, insertion order, dependency/resource keys, external handles,
  timestamps, cancellation/delivery state, compact context previews, and the
  optional failure/resume event with its original ID and retry/claim state.
- `args.json` and `result.json` in that directory: complete arguments and result,
  separate from scheduling metadata.
- `comic.json`: the job's complete comic checkpoint, when applicable.
- `iterations/<number>/meta.json` and `result.json`: iteration state and a bounded
  preview, separately from its complete result.
- `operation.json`: a complete, short-lived redo record for a job mutation,
  including its next metadata and every changed payload.
- `state.json`: allocation high-water marks and migration receipt. Gaps are valid;
  event IDs and insertion order are never reused.
- `initialized`: successful initialization or completed migration.
- `staging/`: unpublished admission directories. A new job enters `items/` only
  after its full admission intent is durable. Unpublished crash leftovers cannot
  execute and are retained for inspection.

JSON records have redundant current `.bak` copies. They are not historical
snapshots. New directories are private (`0700`) and files are private (`0600`).
Symlinks and non-regular record files are rejected. Do not edit live records or
run another Core/manual writer against the same data root.

All stores for a root share one synchronous writer in the Core process, including
during development module reloads. The metadata index is rebuilt from files at
startup. Status, session, call identity, event, and undelivered indexes are
in-memory projections, not another authoritative catalog. Supervisor polling
reads active metadata rather than completed history or large payloads.

Existing `job:...`, `loop:...`, and `checkpoint:...` handles keep their meanings
and ownership checks. Goals and context-recovery checkpoints use saved compact previews;
exact arguments/results remain available through their existing tools.

## Recovery and execution

A mutation saves its full redo record before materializing payloads and metadata.
The redo record remains authoritative until both copies of every affected record
are published. A terminal state and its required failure event commit together
in job metadata. Reads can use the committed operation while repair is pending;
a subsequent mutation first finishes the preceding operation.

Recovery retries every three seconds. Damaged bytes are retained in `.damaged`
files before repair. A readable current replica repairs its peer; conflicting
copies at the same revision are treated as ambiguous. Missing or unreadable
existing storage is not an empty new installation.

Unreadable jobs are excluded from dispatch while unrelated resource-free jobs
can continue. Resource-consuming admission waits while an unreadable ledger
could conceal a reservation. Once the record becomes readable, automatic recovery
restores its index and normal scheduling. An unreadable dependency never becomes
a successful prerequisite.

A result-save failure retries persistence with the returned result held in the
active execution; it does not call the tool again. Chat projection and failure
continuations have separate retry/acknowledgment state. A transcript delivery
failure does not repeat a completed action or regenerate media.

Startup preserves the established recovery policy: resumable coordinators resume;
started actions with unprovable external outcomes become `unknown`. Existing
external handles remain the authority for polling and cancellation. A filesystem
migration cannot provide exactly-once external execution across all crashes.

## Migration commands

Run with the deployment's installed dependencies and Node runtime:

```sh
node scripts/migrate-tool-jobs.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-tool-jobs.mjs --root /path/to/clara-data
node scripts/migrate-tool-jobs.mjs --root /path/to/clara-data --verify
```

Discovery includes configured profiles and every user directory, including
inactive/internal users. Each SQLite database and WAL is copied to a private
temporary snapshot before SQLite opens it read-only. Sources are checked for
changes during copying. Original databases, WAL/SHM files, tables, and rows are
never modified by the migration. Keep them as backups.

The migration preserves job IDs and call keys, source insertion order, timestamps,
arguments/results, ownership, external references, delivery/cancellation state,
event IDs/claims/retries, the event allocation high-water mark, iteration results,
and comic records. Inconsistent associations are reported rather than discarded
or converted into fabricated success.

Every user's source and existing destination is preflighted before publishing
any destination. Dry-run creates no destination files. Interrupted publication
can resume over matching records; conflicting/newer records are not overwritten.
Verification compares all payloads, metadata, counters, record inventory, and
private file permissions before the completion guard is published.

After completion, rerunning migration preserves the live destination. `--verify`
is an exact comparison at cutover against the frozen SQLite source; ordinary
file-backed updates make that comparison stale. Runtime job storage neither
queries nor writes the old domain tables. Fresh users initialize files before
their first shared state database is created; existing installations require the
explicit migration.

## Production cutover and rollback

1. Run offline lifecycle, integration, interruption, and migration tests.
   Rehearse all three commands on a consistent production backup.
2. Preserve the deployed revision, effective service unit, and built app. Install
   an owned `clara.service` startup condition and marker before pushing so the
   boot updater cannot start the unmigrated build. The running Core stays active.
3. Inspect active chats, tool jobs, and playbook work read-only. Wait for current
   work to finish; do not cancel it, submit live prompts, or run generation probes.
4. Stop Core and other writers. Preserve every user's SQLite/WAL/SHM source and
   existing job tree, plus configured profile IDs. Record source hashes after
   writers stop. Build the intended pushed revision in the Clara toolbox.
5. With Core stopped, run dry-run, migration, and verification. Check that the
   original source hashes remain unchanged. Keep the startup hold on any failure.
6. Remove only this migration's startup hold and start Core. Perform one focused
   verification of revision, health, migrated job/result/checkpoint contracts,
   and the served app. Use offline fixtures for mutations and generation behavior.
   Stop after that verification succeeds.

Before new file-backed writes, the preserved old revision/build can use the
untouched SQLite source for rollback. After new jobs, results, checkpoints, or
delivery state are written, SQLite is stale: stop Core and reconcile newer state
before an old-build rollback. Keep original tables and all cutover backups.
