# Event storage

Operator reference for event file storage and recovery. Clara should use the documented tools in
[events and todos](events-todos.md). Normal use does not require editing these files.

Events are shared device-wide records. Core owns `~/.clara/shared/events/`:

- `items/<shard>/<id>.json`: one complete event or recurring series. The shard
  is `floor(id / 1000)`, padded to at least four digits: ID 123 uses
  `items/0000/123.json`, ID 1000 uses `items/0001/1000.json`. Dates never determine
  placement, and rescheduling retains the ID and path.
- `state.json`: the next unused numeric ID, internal revision and bounded
  migration receipt. Reserved/deleted IDs are never reused.
- `operations/<uuid>.json`: complete short-lived redo records containing an
  event mutation and its automation events. Completed records are removed.
- `outbox/<sha256-event-id>.json`: retained delivery receipts, pending events,
  attempt counts, next attempt times, errors and delivery times. The existing
  dispatcher retains delivered receipts for 30 days; pending events are not pruned.
- `initialized`: the completed initialization/migration guard.

Each event retains title, description, all-day flag, date parts, duration,
recurrence, arbitrary metadata, creation/update timestamps and an internal
revision. The primary JSON and `.bak` are redundant current copies, not history.
Files are `0600`; newly created directories are `0700`. No browser storage or
persistent master catalog is used.

## Behavior and recovery

The existing date/recurrence implementation lives in `events/model.ts` and
remains shared with todos and the scheduler. Queries expand occurrences on demand
and preserve their ordering and limits. All series and detached exceptions
participate, even if their anchor or moved date is outside the query window.
This preserves birthdays without a year, additional/excluded dates, cancellations,
DST wall times and cross-year durations. Calendar entries derived from todos
remain projections of the todo files, never duplicate event records.

Core is the single writer. Mutations are synchronous, so overlapping API/tool/
phone requests apply sequentially against current records. Do not run a second
Core or manual/migration writers against the same tree. ID reservations precede
logical publication and may leave gaps. Publishing a complete redo record commits
the logical mutation. Until materialization finishes, reads overlay that record,
subsequent writes wait, and recovery retries on later accesses/dispatcher polls
with a three-second cooldown. Replaying an operation preserves existing delivery
receipts and does not generate a fresh event identity. Deletion removes both
copies before retiring the operation.

A rebuildable in-memory query index refreshes within three seconds and is
invalidated immediately by local mutations. It contains no independent durable
truth. Manual valid file edits become visible on refresh. The redundant-record
recovery cache is bounded to 256 entries. Prefer normal UI/API/tools; do not reset
allocation state or edit operation files.

An unreadable event does not hide healthy neighbors. Valid replicas or last-good
memory copies remain readable; incomplete results carry warnings. The calendar
shows a notice and retries every three seconds while warnings remain; tools
return warnings too. Malformed bytes are preserved before repair writes replace
them. Missing initialization or an incomplete migration is never accepted as an
empty authoritative calendar. Creation requires both allocation copies to be
readable because a missing copy could conceal a higher ID reservation.

Phone synchronization takes a freshly checked complete event snapshot. If it
cannot, both events and calendar-link projections are omitted from that sync
response, preserving the phone's last good state while other entities continue.
Existing phone ownership, provider IDs, conflict handling and offline command
queues remain unchanged. Phone calendar registrations and link metadata remain
in the existing user-state database; this migration does not move those tables.
