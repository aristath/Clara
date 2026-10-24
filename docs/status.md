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
