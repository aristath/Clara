# Playbook queue

Playbooks run when explicitly requested through `run_playbook`, the Playbooks UI, or
`POST /api/playbook-queue`. The original durable queue, playbook runner, and checkpoints
are retained; cron and freshness scheduling have been removed.

The existing queue worker executes one playbook at a time, ordered by priority and
creation time, under the stored run-as identity. Chat activity does not block
explicitly requested work. Configured post-run hooks remain completion callbacks
for queued playbooks, with the original deduplication behavior.

On startup, interrupted explicitly requested work is recovered and resumed from
its checkpoints. A changed playbook definition fails the resumed run instead of
replaying against a different definition. Core shutdown aborts active runs and
waits for the worker to drain.

Legacy `enabled`, `schedule`, and `schedulePolicy` fields remain compatibility
metadata for old definitions; they do not schedule or disable manual execution.
Existing scheduler database records and historical runs are preserved, but
cron/stale queue entries are never claimed or resumed.
New databases do not create scheduler tables; the queue has no foreign key to
scheduler records. The legacy `schedule_id` column remains the work source ID.

The explicit enqueue endpoint retains the original single-item, array, and
`{ "items": [...] }` request forms, playbook inputs, title, deduplication key, and
priority. Requests specifying `eligibleAt` or `eligible_at` are rejected because
delayed playbook scheduling is no longer supported.

Implementation: [queue worker](../src/lib/server/playbooks/queue-worker.ts),
[queue](../src/lib/server/playbooks/queue.ts), and
[manual runs](../src/lib/server/playbooks/manual-runs.ts).
