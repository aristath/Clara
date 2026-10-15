# Core automations

Current automations are structured rules in the active user's server-owned `automations/` files.
See [storage, recovery and migration](automation-storage.md).
The restored [playbook pipelines](playbooks.md) remain a separate runtime for executable
procedures. Device-global coordination does not mean automation rules are stored
in server-owned `playbook-runtime/` files. Each user's global
rules can be shared with their paired phones; device-scoped rules bind an exact
paired device. [store.ts](../src/lib/server/automations/store.ts) owns the contract.

## Rule contract

A rule includes a stable ID, name, revision, enabled/archive state, optional device
key, typed trigger/action, explicit authority, cooldown, retention, creator, and
last-fired time. Supported trigger kinds are `time`, `calendar`, `todo`,
`notification`, `location`, `activity`, `charging`, `connectivity`, `health`, and
`clara`. Actions are `record`, `notify`, `todo_create`, `ask_clara`, and `phone_command`.

Authority is one of observation, recommendation, preparation, confirmation, or
execution. It never grants an Android permission or broadens phone consent.
`ask_clara` uses bounded event context and a completion without tool access.
Template interpolation uses bounded scalar fields rather than executable code.

## Lifecycle and scheduling

The scheduler expands time, due-todo, and starting-calendar occurrences with stable
identities and explicit time zones. Default catch-up covers the preceding 24 hours;
maximum rescan interval is one hour. The event dispatcher retries durable Core
event outbox entries. Calendar/todo/chat bridges and authenticated phone events
feed the same rule evaluator. Cooldown, duplicate suppression, revision checks,
and device scope prevent an observation replay from blindly repeating an action.

Durable run states include observed, recommended, prepared, pending confirmation,
pending execution, executed, denied, skipped, failed, and cancelled. Each run freezes its rule revision; the rule ID/trigger event identifies the decision across revisions. Phone execution remains
pending until an attributable device result, not merely a queue acknowledgement.
Sources: [scheduler](../src/lib/server/automations/scheduler.ts),
[dispatcher](../src/lib/server/automations/dispatcher.ts),
[evaluator](../src/lib/server/automations/evaluator.ts).

## API and tools

`GET/POST /api/automations` list/create. GET/PATCH on `/api/automations/[id]`
read/change; DELETE archives and requires `expected_revision` in the query.
POST `/restore` restores with revision validation. Run history, open decisions,
approval, denial, and cancellation endpoints appear in [the route inventory](api-routes.md#automations).
Stale revisions return conflicts instead of overwriting concurrent edits.

The tools are `automation_add`, `automation_change`, `automation_archive`,
`automation_query`, and `automation_history`. A complete time rule example:

```json
{
  "name": "Evening check-in",
  "trigger": {
    "kind": "time",
    "at": { "year": 2026, "month": 10, "day": 9, "hour": 20, "minute": 0, "timeZone": "Europe/Athens" }
  },
  "action": { "kind": "notify", "title": "Check-in", "body": "Review today's todos." },
  "authority": "execution"
}
```

For changes/archive, include `id` and `expected_revision`; never infer the revision
from a stale client copy. Phone-trigger/action rules require an owned available
paired device. [Tool schemas](../src/lib/server/tools/automations.ts) define the
complete argument shapes and bounds.

## Android and verification

[Android automations](android-automations.md) describes the governed offline
execution subset, fresh mirrored grants, local scheduling, and result reconciliation.
Unpairing/revocation invalidates device authority without turning unrelated user
rules into phone actions.

Core coverage lives in [automations tests](../src/lib/server/automations),
[tool tests](../src/lib/server/tools/automations.test.ts), and
[HTTP tests](../src/server/routes/api/automations/automations.test.ts).
See [development](development.md) for normal verification and the Android guide
for live acceptance. `eval:task` does not validate current rules.
