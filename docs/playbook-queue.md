# Playbook queue

Playbooks run when explicitly requested through `run_playbook`, the Playbooks UI, or
`POST /api/playbook-queue`. The original durable queue, playbook runner, and checkpoints
are retained; cron and freshness scheduling have been removed.

The queue worker executes one top-level playbook at a time, ordered by descending
priority and then creation order, under the stored run-as identity. Durable child
playbooks execute within their parent rather than waiting behind it. Chat activity does not block
explicitly requested work.

On startup, interrupted explicitly requested work is recovered and resumed from
its checkpoints. A changed playbook definition fails the resumed run instead of
replaying against a different definition. A Core-only restart detaches its observer and reattaches to the retained native
execution host. A full release freezes new root admissions, lets accepted work
and its later children finish, and settles canonical publication before replacing
the execution host. A lost physical host preserves confirmed output and records
uncertain active execution as interrupted rather than evaluating its source again.

The `enabled`, `schedule`, and `schedulePolicy` fields are retained definition
metadata; they do not schedule or disable manual execution. Queue and run records
live in the [file-backed runtime store](playbook-runtime-storage.md), not a live
SQLite scheduler. A record's `scheduleId` identifies its work source, such as a
manual or explicitly queued request; it does not refer to a running scheduler.

The explicit enqueue endpoint retains the original single-item, array, and
`{ "items": [...] }` request forms, playbook inputs, title, deduplication key, and
priority. Requests specifying `eligibleAt` or `eligible_at` are rejected because
delayed playbook scheduling is no longer supported.

For normal conversation use, call `run_playbook` instead of constructing queue
requests. It waits for the final result. Use `read_playbook_run` to inspect an existing run.
Authoring, exact inputs, cancellation, and helper behavior are documented in
[playbooks](playbooks.md).

The enqueue API accepts `playbook` (ID or exact display name), optional `inputs`,
`title`, `dedupeKey` (also `dedupe_key`), `reasoning_effort`, and numeric `priority`
(default 0, rounded down). Batches contain 1–500 requests. A duplicate nonempty
deduplication key reuses active work rather than submitting another action.
The enqueue API runs in the global `clara` scope; `runAs: "caller"` is applied
by the manual tool/UI run path, not by this enqueue endpoint. Use the manual
path when a playbook needs the caller's personal library.

Implementation: Go Core's [queue supervisor](../packages/core/domains/playbook_queue.go),
[application admission](../packages/core/domains/playbook_application.go) and
[HTTP handlers](../packages/core/domains/playbook_http.go), using the single
[native runtime writer](../packages/playbook-runtime/operations.go). Native
lifecycle drain uses the same supervisor and retained execution owner.
