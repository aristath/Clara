# Automation storage

The Go automations owner stores each user’s rules, immutable run snapshots, event outbox and action effects in `users/<user-id>/automations/`. Each record retains its checksummed `meta.json` and, where needed, `body.json`, with private permissions and atomic writes. Rules and actions are described in [automations](automations.md).

The `rules/`, `runs/`, `events/` and `effects/` collections use hashed identities and atomic record writes. Pending publications are retained for recovery. Stale revision writes conflict; duplicate event IDs cannot repeat an action. Core todo, calendar and activity events feed the same dispatcher. Each user’s dispatcher and scheduler retain the correct ownership context.

Before executing a Core action, an effect record captures its intent. A returned result survives persistence retries, and restart recovery reuses that result. A model call with an uncertain outcome is never automatically repeated. Cancellation and approval have durable actor receipts. Notification delivery writes to the ordinary web Notifications conversation with a stable deduplication key; todo creation keeps its independent idempotency metadata.

The dispatcher stops admitting events before shutdown, drains active evaluations, and keeps required integrations alive until those evaluations finish. Storage failures retain pending work for retry rather than reporting success.

The retained native execution owner keeps accepted model requests and results until their automation outcome is durable. A replacement Core observes the original physical identity and result; recovery never submits replacement inference. One unavailable user's storage or publication does not block healthy users. Established storage that disappears remains unavailable until restored; it is never initialized as an empty replacement.

Automated todo creation reuses its run metadata after a lost reply. An incomplete todo inventory cannot prove that creation is missing, so that lookup waits for repair before trying again.

[Storage tests](../packages/automations/durability_test.go) and [recovery tests](../packages/core/domains/automation_integration_test.go) exercise local fixtures.

Go Core retains a prepared publication and its returned result before committing through the native automation owner. A lost publication reply retries those exact envelopes rather than regenerating IDs or repeating effects. If Core restarts before the journal reaches disk, later requests restore retained pending publications before admitting new work. Completed canonical records are recognized without reintroducing a pending admission block.

The owner reuses the shared Go record codec and filesystem primitives. Its journal, writer ownership, indexes, and recovery remain specific to automations. Current tests cover native interrupted-write recovery, canonical file contents, application-level lost replies and actual Core process loss.
