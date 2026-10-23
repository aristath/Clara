# Shared status

Clara's shared expression is stored in `~/.clara/shared/status.json`:

```json
{ "text": "☀️ Curious", "updatedAt": 123456789 }
```

The text and timestamp use the existing `ClaraStatus` contract. This is device-wide
state, not a per-user file. `set_status`, `POST /api/status`, `GET /api/status`,
the topbar, activity replay, and phone synchronization retain their contracts.
The status tool/API trims new text and rejects empty updates. File reads and
migration preserve valid stored text and timestamps exactly, including whitespace.
A new installation starts with `{ "text": "", "updatedAt": 0 }`.

## Setting status from Clara

`set_status` defaults to async. Add `"_execution":{"mode":"wait"}` when the
saved status is needed immediately; otherwise wait/inspect the accepted
`data.job_id` through [tool jobs](tool-jobs.md). The saved `data.status` below
belongs to the completed result, not the initial job receipt.

Discover `set_status` with `tools_list({"group":"status"})`, then call
`set_status({"text":"☀️ Curious"})`. It requires a nonempty `text` string and
returns the saved value in `data.status` (`text`, `updatedAt`, epoch milliseconds).
The status is shared across users and clients; it is a short current expression,
not a notification, chat message, or saved memory. There is no separate model
`get_status` tool; clients read `GET /api/status`. HTTP POST uses the same `text`
field. The persistence and migration sections below are for operators, not
required steps when changing status.

## Persistence and recovery

Runtime never reads SQLite for status. Each read retries the JSON file, so an
external edit is visible on the next API/sync read. A changed observed record
publishes `status.updated` and a global `status` sync hint, without a file watcher.
API/tool writes publish those notifications when the new status becomes visible.
Synchronous file updates execute in order within Core, without an await gap.

The existing atomic-file helper writes private (0600), flushed records and keeps
`status.json.bak` as the previous valid status. The first backup contains the first
status, so a failed first primary publication can still recover it. Errors after
publication report that status was applied and may be retried; activity and sync
already reflect the visible value. Failures before publication retain prior status
and do not announce the requested update.

If the primary is unavailable, readers retain the latest valid process copy or
read the backup. If neither is recoverable, reads return empty status and warn
without stopping unrelated functionality. Reads never overwrite damaged files.
An explicit update can repair a recoverable record; damaged regular files are
retained as private `*.damaged` hard links before atomic replacement. A completely
unrecoverable record requires restoring either copy first. No save replaces it
with defaults. Directory/symlink errors do not bypass the storage boundary.

## Explicit offline migration

Rehearse on a consistent copy made with SQLite's backup API. Run as Core's owner:

```sh
node scripts/migrate-status.mjs --root /path/to/copied/.clara --dry-run
node scripts/migrate-status.mjs --root /path/to/copied/.clara
node scripts/migrate-status.mjs --root /path/to/copied/.clara --verify
```

The command opens `app.sqlite` read-only and copies the `clara_status` text and
`updatedAt` without normalization. A missing row receives the empty initial state;
malformed source data is reported instead of being silently discarded. SQLite
rows, tables, and databases remain untouched. Dry-run writes nothing. An existing
primary is preserved, including a newer or damaged one. Migration publishes the
backup before the primary exclusively; interruption after the backup can be resumed
when it still matches the source. A differing backup is retained and reported.

Verification compares both files' actual values with SQLite and checks private
permissions. It is a cutover check, not a permanent comparison: later status updates
will legitimately differ from the retained SQLite backup. Migration never resets
newer status or treats SQLite as a runtime fallback.

## Deployment

1. Complete the development checks and copied-data rehearsal. Before pushing the
   release, install a temporary persistent startup hold for Core, following the
   [device-settings cutover procedure](device-settings.md#deployment-order), using
   `~/.clara-status-migration` and `90-status-migration.conf` instead of its names.
   Leave the current service and model services running during preparation.
2. Check active work, stop Core and other status writers for cutover, and confirm
   the Core process exited. Keep a private backup of the previous build/revision,
   consistent `app.sqlite`, and any existing status/recovery files.
3. Build the intended revision in the production toolbox using the owner environment
   in [operations](operations.md#build-and-activate-an-authorized-release). With Core
   stopped, run dry-run, migration and verification against the production data root.
   Confirm the source database/WAL hashes were unchanged by migration.
4. Remove the startup hold only after verification, reload the user manager and start
   Core. Perform one focused check of the revision, health, preserved status API,
   shared visibility, phone sync and served web artifact, then stop deployment work.
   No live prompts, generation, or GPU jobs are needed.

If conversion fails, retain the startup hold and SQLite backup while addressing the
specific failure. Never start the new Core against an unverified cutover.
