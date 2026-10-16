# Todo storage and migration

Operator reference for todo storage, recovery, and one-time conversion from
older installations. Clara should use the documented tools in
[events and todos](events-todos.md). Normal use does not require running
a migration or editing these files. The cutover procedure applies only when
converting an installation that still uses the old store.

Todos are device-wide shared records, independent of the signed-in user.
Core owns `~/.clara/shared/todos/`:

- `active/<id>.json`: unarchived tasks, including completed ones.
- `archived/<year>/<id>.json`: archived tasks grouped by `archivedAt`'s UTC
  calendar year, padded to four digits. Archive/restore moves retain the ID.
- `state.json`: the next unused numeric ID and ordering high-water mark, plus
  bounded revision/migration control. Deleted or reserved IDs are never reused.
- `operations/<uuid>.json`: complete, short-lived redo records for interrupted
  mutations. These are removed after task files and events are materialized.
- `outbox/<sha256-event-id>.json`: todo automation delivery/retry state and
  deduplication receipts, using the existing dispatcher's 30-day delivered
  receipt retention. Pending events are never removed by retention.
- `initialized`: the completed initialization/migration guard.

Each task retains the public `TodoItem` fields plus an internal revision,
recurrence-successor ID, and reciprocal dependent IDs. These task-owned
relationships are saved in the same operation as forward dependencies; deletion
can therefore clean affected tasks without an archive-wide scan or a separate
persistent index. The successor pointer prevents duplicate recurrence children.
Each JSON record has a current `.bak` copy;
these are recovery replicas, not task history. Files are private (`0600`), and
new directories are `0700`. There is no persistent task catalog or browser
storage. The bounded recovery cache holds at most 256 records.

## Reads, edits, and recovery

Active listings, creation, edits, dependency checks, and recurrence completion
do not deserialize unrelated archived tasks. Archive listings/searches stream
task bodies and retain only a page of matching results, with continuation in
the tools/API. Filename discovery uses an in-memory ID set. The web editor
loads the active set for dependency ordering; historical pages stay lazy.
Phone synchronization retains its existing complete-snapshot wire contract.
Deleting a referenced task reads only its own dependency, dependent, and
recurrence neighbors, including archived neighbors where necessary.

Mutations are synchronous within the owning Core process. Core reserves IDs
before publishing a redo record; failed, unpublished operations may leave gaps.
Publishing the operation commits the logical change. Interrupted materialization
remains visible through the operation, then retries on subsequent access and
dispatcher polls, with a three-second recovery cooldown. Completed operation
records and old archive/active locations are retired durably. Deletion includes
recovery copies, preventing a backup-only task from reappearing after restart.

Reads inspect files on each access, so valid external edits are noticed without
a watcher. Prefer the UI/API/tools for relationships and moves. Manual edits must
retain record identity, valid fields, consistent reciprocal relationships, and
the revision/allocation high-water marks. Do not edit or remove operation files
or reset allocation state. After a
cold restart, both allocation copies must be valid before creating tasks; a
lone copy could predate an already published ID reservation.

Malformed records are preserved, with `.damaged` copies retained before repair
writes replace them. Valid backup/cache copies can keep records readable.
Listings isolate unreadable individual tasks and report warnings. Unavailable
directories or ambiguous recovery state never become an authoritative empty
collection. An incomplete todo snapshot is omitted from phone sync, preserving
the phone's last good todos while other entities continue syncing. Storage
recovery does not start models or stop unrelated Core features.

## Offline migration

The explicit migration reads `~/.clara/todos.sqlite` read-only. Runtime todo
storage never opens it, and refuses fresh initialization over an unmigrated
legacy database. Keep the original database, its data, and backups untouched.

Run with the deployment's Node runtime and installed dependencies:

```sh
node scripts/migrate-todos.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-todos.mjs --root /path/to/clara-data
node scripts/migrate-todos.mjs --root /path/to/clara-data --verify
```

Dry-run creates no files. Verification compares actual task values, dependency
and recurrence links, archive placement, the SQLite allocation sequence, every
retained outbox entry (including retry/delivery state), replicas, unexpected
records, and private permissions. A missing/malformed source is an error, not
an empty installation. Verification is a cutover check against the frozen source;
after normal runtime edits, differences from that source are expected.

Incomplete migration is resumable. Existing destination values are preserved;
conflicts must be resolved before Core is started. A completion receipt prevents
later reruns from resurrecting tasks deleted after cutover. Migration never
falls back to live SQLite or overwrites newer destination data.

## Deployment procedure

1. Rehearse dry-run, migration, and verification locally against a consistent
   SQLite backup of production. Run local interruption and behavioral tests.
2. Before pushing, install a Core startup hold that survives the boot updater:
   a `clara.service` user-unit drop-in with
   `ConditionPathExists=!%h/.clara-todos-migration` and its marker file.
   Reloading the unit must leave the currently running service alone.
3. Check actual running chats, jobs, queue work, and playbooks before stopping
   Core. Do not interrupt active work. Leave model services alone.
4. Stop only Core and ensure manual todo/outbox writers are stopped. Preserve
   the previous revision, build, effective unit, a consistent private SQLite
   backup, and any preexisting todo file tree.
5. Build the intended pushed revision. Run migration dry-run, migration, and
   verification while Core remains stopped. Confirm the original SQLite and
   WAL contents are unchanged. Keep the startup hold if anything fails.
6. Remove only the migration's own hold/drop-in, reload the unit, and start Core.
   Perform one focused verification of revision/health, preserved task data,
   active/archive pagination, sync, and the served todo interface. Use local
   fixtures for destructive operations, recurrence, and automation execution.

Before Core has accepted new writes, rollback can restore the preserved build
and revision against the untouched SQLite source. After accepting file-backed
writes, SQLite is stale: keep Core stopped and reconcile newer task and delivery
state before considering an old-build rollback. Never reset files or replay old
events blindly. Leave all backups in place after a successful cutover.
