# Playbook execution storage

This is an operator reference for storage repair and an existing SQLite
installation's one-time cutover. Clara creates, edits, and runs playbooks using
the [authoring guide](playbooks.md); she does not need to manage these records.
Do not run migration or deployment commands as part of ordinary playbook use.

Core owns the device-wide queue and run history in `~/.clara/playbook-runtime/`.
Definitions and artifacts remain in their existing playbook directories. Run logs
and `.work/orchestrator.<run-id>.json` checkpoints retain their existing owners.
Per-user tool jobs keep the original playbook run ID when waiting or reattaching.

## Layout and writer

- `queue/<hash-prefix>/<ID-hash>/`: one work request; small `meta.json` and separate `inputs.json`.
- `runs/<hash-prefix>/<ID-hash>/`: run metadata, inputs, artifacts and final-output pointer.
- `runs/.../steps/<logical-step-ID-hash>/`: checkpoint metadata, artifact references and saved string output.
- `runs/.../events/<timestamp>-<global-ID>.json`: complete structural event payloads, in original chronological/ID order.
- `state.json`: bounded order/event/revision allocation state, including the migrated SQLite sequence high-water.
- `pending/<operation-ID>.json`: short-lived recoverable transactions; removed after all records are durable.
- `initialized`: verified initialization/migration guard.
- `writer.json`: exclusive Core ownership, recording PID and Linux process start identity.

Exact IDs remain inside records; slashes and loop paths never become filesystem
paths. Every data record has two current copies, revision and checksum. The
established atomic helper flushes files and containing directories. Damaged
regular-file bytes are preserved as `.damaged` files when repaired. Files are
private; symlinks and non-regular records are rejected.

One Core process may write this root. Store handles share a process-wide writer
across module reloads. A second live process is rejected; a dead PID/start identity
can be reclaimed. Operators must serialize service starts and offline migration.
An ambiguous ownership file must be restored from backup while Core is stopped;
Core must not guess that another writer is absent.

## Durability and recovery

Manual admission links run and work request in one transaction. Claims are
synchronous and durable before execution. Step events, saved outputs and succeeded
checkpoints are published together before progress delivery or advancing the
executor. Final run status and linked queue completion are reconciled in the
same transaction. A redo operation can replay after any partial publication;
newer record revisions are never replaced by older operations.

Temporary persistence failures retry after three seconds, retaining the returned
result/event in memory rather than repeating the action. Queue recovery polls
again after five seconds. Corrupt run/checkpoint bodies are isolated and retried;
unrelated readable queue entries can continue. Unknown identities block new
deduplication admission; ambiguous journals with unknown affected records withhold
claims. Missing or incomplete storage never initializes an authoritative empty
queue over an existing SQLite installation.

There is no claim of exactly-once execution across external systems. If an
external effect happens before any durable result can be saved and the process
is killed, the outcome remains uncertain. Existing `non_resumable` policy refuses
to repeat interrupted actions. Definition hashes, idempotency keys, nested run
IDs and orchestrator helper checkpoints continue to govern replay.

Active queue metadata is indexed once and updated by the writer. Polling uses
active metadata only, without completed-history scans or large input/output
reads. Step recovery reads the exact saved output directly. Event reads enumerate
ordered filenames and read only the requested page's payloads. Indexes are
rebuildable; there is no growing global catalog or global event log.

## Offline migration

Use the deployment's supported Node runtime (Node 22.23 or Node 24), with installed
dependencies. Stop Core and any other playbook writers for cutover:

```sh
node scripts/migrate-playbook-runtime.mjs --root /path/to/.clara --dry-run
node scripts/migrate-playbook-runtime.mjs --root /path/to/.clara
node scripts/migrate-playbook-runtime.mjs --root /path/to/.clara --verify
```

The CLI copies `app.sqlite` and its WAL after checking stable source signatures,
then opens only the private copy read-only. Original SQLite files, tables,
legacy settings rows and all existing settings/security files remain untouched.
Preserve DB, WAL and SHM together in backups. Dry-run does not publish destination
files. All retained histories, including deleted definitions/users, are retained.
Orphan rows stop preflight with explicit diagnostics; missing historical outputs
are reported without inventing data. The event sequence high-water survives even
when the corresponding old events were removed previously.

Preflight examines every existing destination before writes. Interrupted exact
migrations can resume and missing copies can be filled. Conflicting/newer state
is preserved and rejected. Completion is published only after all expected
records/copies/counters verify. Verification is an exact cutover check; after
runtime writes advance the files, replaying an old SQLite snapshot is rejected.
There is no runtime SQLite fallback or dual writing.

## Deployment and rollback

1. Rehearse against a consistent production copy on the workstation using mocked
   execution tests. Never submit production prompts, playbooks or GPU jobs.
2. Preserve the previous revision, build, served web assets and effective service
   unit. Install a task-specific service startup condition/marker before pushing
   so boot-time auto-update cannot start an unmigrated build.
3. Inspect actual chat queue state, file-backed tool jobs, and playbook queue/live
   runs read-only. Wait for accepted current work to finish; do not abort it.
4. Stop Core and confirm its process exited. Capture DB/WAL/SHM hashes **after**
   shutdown (SQLite shutdown can checkpoint). Back up sources and any destination.
5. Build the intended pushed revision with writers stopped. Run dry-run, migrate
   and verify. Compare original source hashes before starting Core.
6. Remove only this cutover's startup hold, reload units and start Core. Perform
   one focused verification of revision, health, migrated data/read APIs and
   served app. Do not submit a production execution test.

Before the new Core writes files, rollback can restore the preserved build/revision
and service configuration against unchanged SQLite. Preserve failed destination
files rather than deleting them. Once file-backed execution has accepted or
completed any work, SQLite is stale: stop writers, preserve both states and
reconcile newer queue/run/checkpoint/event state before using an old build. There
is no automatic reverse migration. Prefer a forward repair against the current
files. Never reset files to the old SQLite snapshot or replay completed effects.

The workstation rehearsal on 2026-10-15 retained 53 work items, 78 runs, 88 steps,
434 events and 81 saved outputs, with next event ID 637685 and no inconsistencies.
Final cutover counts may differ if Clara completes more work before shutdown.
