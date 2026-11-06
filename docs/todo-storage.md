# Todo storage

Operator reference for todo file storage and recovery. Clara should use the documented tools in
[events and todos](events-todos.md). Normal use does not require editing these files.

Todos are device-wide shared records, independent of the signed-in user.
The [Go todos package](../packages/todos/README.md) owns
`~/.clara/shared/todos/`. Core delegates through its TypeScript adapter:

- `active/<id>.json`: unarchived tasks, including completed ones.
- `archived/<year>/<id>.json`: archived tasks grouped by `archivedAt`'s UTC
  calendar year, padded to four digits. Archive/restore moves retain the ID.
- `state.json`: the next unused numeric ID and ordering high-water mark, plus
  bounded revision control. Deleted or reserved IDs are never reused.
- `operations/<uuid>.json`: complete, short-lived redo records for interrupted
  mutations. These are removed after task files and events are materialized.
- `outbox/<sha256-event-id>.json`: todo automation delivery/retry state and
  deduplication receipts, using the existing dispatcher's 30-day delivered
  receipt retention. Pending events are never removed by retention.
- `creates/<sha256-request-id>.json`: durable task IDs and input hashes for
  idempotent API creates. These receipts survive task deletion so a delayed
  retry cannot recreate a deleted task. Creates without `requestId` retain
  their existing behavior. `creates/initialized` and the allocation state's
  `createReceiptsInitialized` flag distinguish established storage from first
  setup. Existing stores are adopted on the first idempotent create. A missing
  established directory or guard retains the request until storage returns;
  ordinary reads and edits remain available.
- `initialized`: the completed initialization guard.

Each task retains the public `TodoItem` fields plus an internal revision,
recurrence-successor ID, and reciprocal dependent IDs. These task-owned
relationships are saved in the same operation as forward dependencies; deletion
can therefore clean affected tasks without an archive-wide scan or a separate
persistent index. The successor pointer prevents duplicate recurrence children.
Each record has one canonical JSON file, written atomically with mode `0600`.
New directories use `0700`. There is no persistent task catalog or browser storage.

## Reads, edits, and recovery

Active listings, creation, edits, dependency checks, and recurrence completion
do not deserialize unrelated archived tasks. Archive listings/searches stream
task bodies and retain only a page of matching results, with continuation in
the tools/API. Filename discovery uses an in-memory ID set. The web editor
loads the active set for dependency ordering; historical pages stay lazy.
Phone synchronization retains its existing complete-snapshot wire contract.
Deleting a referenced task reads only its own dependency, dependent, and
recurrence neighbors, including archived neighbors where necessary.

File mutations are serialized by the owning Go engine; date calculations yield
so Core stays responsive and other reads/edits can continue. It reserves IDs
before publishing a redo record; failed, unpublished operations may leave gaps.
Publishing the operation commits the logical change, including any create receipt.
Create retries check that receipt again after date work yields; the same identity
and input return the existing task without another task or automation event.
Receipts retain no task text. If the task was deleted, retry reports the completed
creation and deletion instead of recreating it.
A reused identity with different input is rejected. Missing receipts are read
directly by their hashed path; creating a task does not scan archived tasks. Interrupted materialization
remains visible through the operation, then retries on subsequent access and
dispatcher polls, with a three-second recovery cooldown. Completed operation
records and old archive/active locations are retired durably. A completed deletion
removes its canonical task record.

Reads inspect files on each access, so valid external edits are noticed without
a watcher. Prefer the UI/API/tools for relationships and moves. Manual edits must
retain record identity, valid fields, consistent reciprocal relationships, and
the revision/allocation high-water marks. Do not edit or remove operation files
or reset allocation state. After a
cold restart, `state.json` must be valid before creating tasks.

Malformed canonical records are left untouched by reads.
Listings isolate unreadable individual tasks and report warnings. Unavailable
directories or ambiguous recovery state never become an authoritative empty
collection. An incomplete todo snapshot is omitted from phone sync, preserving
the phone's last good todos while other entities continue syncing. Storage
recovery does not start models or stop unrelated Core features.
