# Automation storage

The Go automations owner stores each user’s rules, immutable run snapshots, event outbox and action effects in `users/<user-id>/automations/`. Each record retains its checksummed `meta.json` and, where needed, `body.json`, with private permissions and atomic writes. Rules and actions are described in [automations](automations.md).

The `rules/`, `runs/`, `events/` and `effects/` collections use hashed identities and atomic record writes. Pending publications are retained for recovery. Stale revision writes conflict; duplicate event IDs cannot repeat an action. Core todo, calendar and activity events feed the same dispatcher. Each user’s dispatcher and scheduler retain the correct ownership context.

Before executing a Core action, an effect record captures its intent. A returned result survives persistence retries, and restart recovery reuses that result. A model call with an uncertain outcome is never automatically repeated. Cancellation and approval have durable actor receipts. Notification delivery writes to the ordinary web Notifications conversation with a stable deduplication key; todo creation keeps its independent idempotency metadata.

The dispatcher stops admitting events before shutdown, drains active evaluations, and keeps required integrations alive until those evaluations finish. Storage failures retain pending work for retry rather than reporting success.

[Storage tests](../src/lib/server/automations/files.test.ts) and [recovery tests](../src/lib/server/automations/recovery.test.ts) exercise local fixtures.

The application adapter retains a prepared publication and its returned result before asking Go to commit it. A lost worker reply retries those exact envelopes rather than regenerating IDs or repeating effects. If the worker restarts before the journal reaches disk, later requests restore retained pending publications before admitting new work. Completed canonical records are recognized without reintroducing a pending admission block.

The owner reuses the shared Go record codec and filesystem primitives. Its journal, writer ownership, indexes, and recovery remain specific to automations. Tests include captured TypeScript results and exact final file bytes, native interrupted-write recovery, and application-level worker-reply failures.
