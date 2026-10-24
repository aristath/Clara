# Automation storage and migration

Core owns each user’s rules, immutable run snapshots, event outbox and action effects in `users/<user-id>/automations/`. The live engine uses JSON files with private permissions and recovery copies. Rules and actions are described in [automations](automations.md).

The `rules/`, `runs/`, `events/` and `effects/` collections use hashed identities and atomic record writes. Pending publications are retained for recovery. Stale revision writes conflict; duplicate event IDs cannot repeat an action. Core todo, calendar and activity events feed the same dispatcher. Each user’s dispatcher and scheduler retain the correct ownership context.

Before executing a Core action, an effect record captures its intent. A returned result survives persistence retries, and restart recovery reuses that result. A model call with an uncertain outcome is never automatically repeated. Cancellation and approval have durable actor receipts. Notification delivery writes to the ordinary web Notifications conversation with a stable deduplication key; todo creation keeps its independent idempotency metadata.

The dispatcher stops admitting events before shutdown, drains active evaluations, and keeps required integrations alive until those evaluations finish. Storage failures retain pending work for retry rather than reporting success.

An offline migration for independent historical **Core** rules/runs/events remains available:

```sh
node scripts/migrate-automations.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-automations.mjs --root /path/to/clara-data
node scripts/migrate-automations.mjs --root /path/to/clara-data --verify
```

It preflights every user, snapshots source SQLite files read-only, and refuses conflicting destination records. Original data is not deleted. It does not reinstate Android providers, phone commands, local execution grants or a native transport. These commands are operator actions, not ordinary startup work.

[Storage tests](../src/lib/server/automations/files.test.ts), [recovery tests](../src/lib/server/automations/recovery.test.ts), and [migration tests](../src/lib/server/automations/migrate.test.ts) exercise local fixtures. Production migration or activation has not been performed for this replacement.
