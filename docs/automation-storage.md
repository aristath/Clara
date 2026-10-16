# Automation storage and migration

Operator reference for automation storage, recovery, and one-time conversion from
older installations. Clara should use the documented tools in
[events and todos](events-todos.md) and [automations](automations.md). Normal use does not require running
a migration or editing these files. The cutover procedure applies only when
converting an installation that still uses the old store.

Core owns automation state in `users/<user-id>/automations/`. Rules, execution
history, event delivery and local phone grants no longer open or initialize
SQLite. The original automation tables in `.state.sqlite` remain untouched
backups. Phone observations, commands, audit and sync receipts retain their
existing SQLite owner. Android's local database is unchanged.

## Records and ownership

`rules/`, `runs/`, `events/`, `grants/` and small recoverable `effects/` contain
independent records. Each directory is sharded by two pairs of hexadecimal
characters and then the full SHA-256 of the exact logical ID. Each record has
`meta.json` and, for large payloads, `body.json`, with redundant current `.bak`
copies, checksums and a monotonically allocated storage revision. Hashing only
encodes paths; logical IDs, timestamps, rule revisions and ordering are preserved.

Metadata indexes are rebuildable process memory, not another authoritative
catalog. Active scheduling and delivery use active metadata; completed payloads
are not opened while polling. Rule/event deduplication has an indexed lookup.
History reads support `limit` and optional `after_id` (the last returned run ID),
ordered by creation time descending and then ID descending. Each user's store,
scheduler, phone-command reconciliation and private activity bridge remains bound
to that user. Shared todo/calendar outboxes remain with their existing owners;
the dispatcher evaluates their events for user-owned rules before acknowledging.

The supported model is one Core writer per data root on one Linux host. A
private `writer.json` records the PID and process start identity. Another live
writer is rejected; a dead writer is reclaimed. Do not point two Core instances
or an offline migration at the same live store. `state.json` only allocates
storage revisions; it is not a growing catalog. `initialized` distinguishes a
complete store from a missing/incomplete migration.

## Recovery and execution

A short redundant `pending/` redo record is flushed before multi-record changes.
Run admission, event identity and cooldown advance together; grant replacement
and offline report acceptance also commit together. Restart reapplies incomplete
operations. Copies with invalid checksums are preserved as `.damaged` bytes when
repairing from a valid current copy. An unreadable record is never an empty or
successful result. Recovery retries every three seconds. Unknown run identities
block new admissions until recoverable, rather than risking a duplicate action.
Readable existing work and other users can continue.

Returned action results remain owned in memory while saving is retried. Saved
effect results are reused after restart. Normal event evaluation remains ordered;
a retained save retry lets unrelated events proceed. Shutdown drains accepted
work and activity saves. Notifications, todo creation and phone commands retain
their owner's stable dedupe identities. This is not a claim of exactly-once
external effects. A model request interrupted before its answer was durably saved
is marked uncertain and is not automatically issued again. Historical pending
executions without cutover evidence stay pending and are reported by migration.

A phone command is accepted separately by the phone owner, deduped by automation
run ID, and linked using a retryable file save. Reconciliation can recover a
missing link from that stable command identity. Queue/receipt acknowledgement
never means execution: only an attributable terminal device result settles a run.
Cancellation saves intent first, uses the command owner's cancellation decision,
and can resume from the committed command outcome. An executing Core action is
not reported cancelled while its result is still outstanding.

Pure automation Pipe writes commit their replayable acknowledgement with their
file changes. A failed SQL receipt save is repaired from that file proof. Phone
privacy deletion instead commits deletion and its pending receipt together in
SQLite, then removes automation observations and saves the final acknowledgement.
The dispatcher resumes committed cleanups after restart; pending cleanup receipts
are exempt from ordinary receipt expiry. Device revocation saves an automation
cleanup intent before changing the registry, retaining the original revocation
time for grant handling. Source imports never emit automation events inside a
transaction which can roll back. Ordinary phone observation imports and the
explicit automation-event batch remain separate existing contracts.

Runtime retention prunes completed runs under their rule retention and delivered
events after the existing delivery retention. Open decisions and historical grants
remain available. Completed effect/receipt bookkeeping is retired. Privacy deletion
overwrites both active payload copies and removes damaged payload copies in that
record; preserved offline SQLite/backups are not modified.

## Offline migration

Run with the deployment-supported Node runtime and installed dependencies:

```sh
node scripts/migrate-automations.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-automations.mjs --root /path/to/clara-data
node scripts/migrate-automations.mjs --root /path/to/clara-data --verify
```

The command discovers all real user directories, including retained users outside
the login registry. It copies each SQLite database, WAL and SHM privately with
stable source signatures, opens only the private copy, and leaves originals
unchanged. Missing historical snapshots, orphan records and inconsistent identities
are reported instead of guessed. No retention pruning happens during conversion.
All user destinations are preflighted before publication; conflicting/newer files
are preserved. Matching interrupted publication can resume. Completion is published
only after both record copies verify. `--verify` compares the initial cutover state,
not a store which has subsequently accepted runtime writes.

## Deployment and rollback

1. Rehearse all three commands on a consistent production backup on the workstation.
   Keep original DB/WAL/SHM copies, source hashes, reports and any destination files.
2. Preserve the deployed revision, build, web assets and effective service unit.
   Add a temporary service condition/hold so boot auto-deployment cannot start the
   unmigrated revision. Leave Core running while waiting for active chats, jobs,
   playbooks and actual automation execution to finish. Pending approvals and
   future scheduled events do not need to finish.
3. Stop Core and relevant writers. Capture the final source files and hashes
   **after** shutdown, because SQLite can checkpoint during shutdown. Preserve
   existing automation destinations. Build the intended pushed revision while
   stopped, migrate, verify, and check source hashes remain identical.
4. Remove the temporary hold and start Core. Perform one focused read-only check
   of revision, health, automation reads/sync, legacy automation rows and served
   assets. Do not generate model jobs, notifications or phone commands as tests.
   Ordinary phone SQLite activity may change its unrelated tables after restart;
   compare legacy automation rows rather than whole-database hashes then.

Before any new file-backed writes, stop Core, restore the preserved old build,
revision and unit, and retain the new destination separately for diagnosis.
Once new file-backed state exists, the SQLite snapshot is stale: do not switch
back to it as authority. Preserve files and reconcile new rules, approvals,
commands and outcomes before a rollback. Backups are retained; never delete or
truncate the original automation tables as part of cutover or cleanup.
