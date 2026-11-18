# Automation events

Common event normalization, delivery receipts, retry arithmetic and the flat
outbox implementation are shared by todos, calendar events and automations.
Equivalent numeric input is normalized once; IDs and payload data stay opaque.
`ValidateReceipt` shares the flat stored-record rules and numeric normalization
for todos and calendar; each owner retains its existing error message.

Automations keeps evaluation-only rule identity checks and its indexed
metadata/body storage. Todos and calendar keep their existing flat record
layouts. Each owner retains its transaction, replay, damaged-record isolation
and delivery ordering behavior; this package adds no durable files or migration.

Shared `jsonvalue` provides value representations and numeric coercion. This
module owns event semantics and uses owner-supplied backend callbacks for
persistence, without importing filesystem operations.
The automations contract tests compare producer and consumer normalization.
