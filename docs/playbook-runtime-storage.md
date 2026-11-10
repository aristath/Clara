# Playbook execution storage

This is an operator reference for storage and recovery. Clara creates, edits, and runs playbooks using
the [authoring guide](playbooks.md); she does not need to manage these records.

The Go package `packages/playbook-runtime` owns the device-wide queue and run history
in `~/.clara/playbook-runtime/`. The retained `.bin/core --execution-provider`
process composes its sole writer directly. Go Core owns queue supervision,
admission and public APIs; its replacement reattaches to that same writer and
accepted physical calls. The TypeScript store and callback transaction bridge
are removed. Build Core with `npm run core:build`; run storage race tests and vet
with `npm run playbooks:check`.
Definitions and artifacts remain in their existing playbook directories. Run logs
and `.work/orchestrator.<run-id>.json` checkpoints retain their existing owners.
Per-user tool jobs keep the original playbook run ID when waiting or reattaching.

## Layout and writer

- `queue/<hash-prefix>/<ID-hash>/`: one work request; small `meta.json` and separate `inputs.json`.
- `runs/<hash-prefix>/<ID-hash>/`: run metadata, inputs, artifacts and final-output pointer.
- `runs/.../steps/<logical-step-ID-hash>/`: checkpoint metadata, artifact references and saved string output.
- `runs/.../events/<timestamp>-<global-ID>.json`: complete structural event payloads, in original chronological/ID order.
- `state.json`: bounded order/event/revision allocation state, including retained high-water marks.
- `pending/<operation-ID>.json`: short-lived recoverable transactions; removed after all records are durable.
- `initialized`: verified initialization guard.
- `writer.json`: exclusive native-writer ownership, recording PID and Linux process start identity.

Exact IDs remain inside records; slashes and loop paths never become filesystem
paths. Every data record has one canonical JSON file with a revision and checksum.
The atomic helper flushes files and containing directories. Unreadable records
report errors without being modified by reads. Files are private; symlinks and
non-regular records are rejected.

One retained native execution process may write this root. Core callers share
that owner through the private mode-0600 `execution.sock`. A second live writer is rejected; a dead PID/start identity
can be reclaimed. Operators must serialize service starts and offline maintenance.
An ambiguous ownership file must be restored from backup while Core is stopped;
Core must not guess that another writer is absent.

## Retention

Core automatically deletes finished queue items and playbook runs after 24 hours,
checking at startup after queue recovery and every five minutes. Successful, failed,
cancelled and terminal interrupted runs share this policy. Retention is measured from
completion or the last update, whichever is later. Older records without a completion
timestamp use their last update.

Linked queue items and nested runs stay together until every member has expired.
Records still needed by unfinished tool jobs are retained as well. Unreadable inventories
or pending saves defer cleanup. Expiration removes the whole execution record, including
inputs, steps, outputs and events; playbook definitions and user assets
are unaffected. The Runs screen and run lookup tools therefore expose recent history only.
Duplicate-request protection for expired run IDs ends with retention.

Directories are first moved out of the live inventory into `expired/`, then permanently
deleted. An interrupted deletion is retried on the next cleanup pass, including after
restart; this is not a desktop Trash folder or a retained archive.

## Durability and recovery

Manual admission links run and work request in one transaction. Manual and queued
admission wait for recoverable saves and return the original run or work-item ID.
The manual live stream is created before publication so progress during recovery
is retained. Claims are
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
queue when an existing file inventory is incomplete.

The native owner stages a fixed operation batch and retains its immutable redo
operation and original returned value while retrying publication, including a
lost commit reply.
Retries publish the same revisions and event IDs. JSON values and checksums use
the shared ordered-JSON codec also used by conversation storage; existing records
keep their format, property order and checksums. No data conversion is required.

Core also retains the descriptions of deferred recovery and unpublished operations
in the existing native receipts. A replacement native owner restores the retained
admission and claiming guards
before processing new work. Completed publications are acknowledged without another
write, and repaired records resume through the same recovery path.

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
