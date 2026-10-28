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

`set_status` returns the saved status. Successful inline presence and status updates do not require another generation.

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

The atomic-file helper publishes a single private (`0600`), flushed `status.json`.
Errors after publication report that status was applied and may be retried;
activity and sync already reflect the visible value. Failures before publication
retain the previous status and do not announce the requested update.

A missing status file reads as empty status. Malformed or unreadable status
reports an error and is left untouched by reads. An explicit update atomically
replaces the primary file. Directory and symlink errors do not bypass the storage
boundary.
