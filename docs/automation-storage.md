# Automation storage

Core owns each user’s rules, immutable run snapshots, event outbox and action effects in `users/<user-id>/automations/`. The live engine uses one canonical JSON file per record, with private permissions and atomic writes. Rules and actions are described in [automations](automations.md).

The `rules/`, `runs/`, `events/` and `effects/` collections use hashed identities and atomic record writes. Pending publications are retained for recovery. Stale revision writes conflict; duplicate event IDs cannot repeat an action. Core todo, calendar and activity events feed the same dispatcher. Each user’s dispatcher and scheduler retain the correct ownership context.

Before executing a Core action, an effect record captures its intent. A returned result survives persistence retries, and restart recovery reuses that result. A model call with an uncertain outcome is never automatically repeated. Cancellation and approval have durable actor receipts. Notification delivery writes to the ordinary web Notifications conversation with a stable deduplication key; todo creation keeps its independent idempotency metadata.

The dispatcher stops admitting events before shutdown, drains active evaluations, and keeps required integrations alive until those evaluations finish. Storage failures retain pending work for retry rather than reporting success.

[Storage tests](../src/lib/server/automations/files.test.ts) and [recovery tests](../src/lib/server/automations/recovery.test.ts) exercise local fixtures.
