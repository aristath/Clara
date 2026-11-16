# Core automations

Automations are structured rules in the active user's server-owned `automations/` files.
The [Go automations package](../packages/automations/README.md) owns rule normalization,
matching, scheduling, event dispatch, execution coordination, recovery, and durable event/effect records. It runs inside Go Core
through `packages/agenda` with the existing calendar and todo owners. Go Core supplies profile context, native activity subscriptions, and direct
notification, todo and retained model integrations.
See [storage and recovery](automation-storage.md).
[Playbooks](playbooks.md) provide executable
procedures. Device-global coordination does not mean automation rules are stored
in server-owned `playbook-runtime/` files. Rules belong to their user and execute in Core. [Native application policy](../packages/core/domains/tool_automations.go) preserves the public contract.

## Rule contract

A rule includes a stable ID, name, revision, enabled/archive state, typed trigger/action, explicit authority, cooldown, retention, creator, and
last-fired time. Supported trigger kinds are `time`, `calendar`, `todo`,
and `clara`. Actions are `record`, `notify`, `todo_create`, `ask_clara`.

Authority is one of observation, recommendation, preparation, confirmation, or
execution.
`ask_clara` uses bounded event context and a completion without tool access.
Template interpolation uses bounded scalar fields rather than executable code.

## Lifecycle and scheduling

The scheduler expands time, due-todo, and starting-calendar occurrences with stable
identities and Clara’s configured application timezone. Default catch-up covers the preceding 24 hours;
maximum rescan interval is one hour. The event dispatcher retries durable Core
event outbox entries. Calendar/todo/chat bridges
feed the same rule evaluator. Cooldown, duplicate suppression, revision checks,
prevent an observation replay from blindly repeating an action.

Durable run states include observed, recommended, prepared, pending confirmation,
pending execution, executed, denied, skipped, failed, and cancelled. Each run freezes its rule revision; the rule ID/trigger event identifies the decision across revisions. Actions execute in Core with durable effect records.
Sources: [native runtime](../packages/automations/runtime.go),
[native execution](../packages/automations/execution.go), and
[Core integration](../packages/core/domains/automation_integration.go).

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
from a stale client copy. [Tool schemas](../data/tools/registry.json) define the
complete argument shapes and bounds.

## Writing and maintaining rules with tools

Automation calls wait for their actual result. Use the returned rule ID for subsequent edits.

Discover the relevant tool with `tools_list({"group":"automations"})`. `automation_add` requires `name`,
`trigger`, `action`, and `authority`; the JSON above is its argument object.
Optional top-level arguments are `enabled` (default true), `cooldown_minutes` (integer 0–43200, default 0),
and `retention_days` (integer 1–3650, default 90). Names are limited to 160
characters. Creation returns `data.rule`, including its string UUID `id` and
numeric `revision`. A rule record is not proof its future action ran.

Use `automation_query({"archived":"active"})` to read current `data.rules`.
Optional `query` is a case-insensitive substring of name, trigger, or action;
`archived` accepts `active` (default), `archived`, or `all`. There is no `automation_show` tool or query ID
filter: select the returned rule by its actual ID.

Call `automation_change` with `id`, its current `expected_revision`, and only
the fields to change. Supplied trigger/action objects replace the complete
object; omitted fields stay unchanged. On a revision conflict, query again,
reconcile the intended change, and retry with the current revision. Do not
blindly increment an old revision. Set `enabled:false` to pause a rule.
`automation_archive` takes `id` and `expected_revision`; `restore:true` restores
an archived rule. Read the returned `data.rule` after either operation. Archive
is not permanent deletion, and an archived rule must be restored before editing.

`automation_history` takes the rule `id`, optional `limit` (1–500, default 50),
and optional `after_id` (the last returned run ID). Read `data.runs`, newest
first, and keep passing the last ID for older pages. Inspect each run's
`status`, `result`, and `error`; an executed notification action means it was
saved in the Notifications conversation, not that a person saw it. History IDs identify runs, not rules.
Open decisions and approval/denial/cancellation are available in the web UI and
HTTP routes; these five model tools do not grant approval themselves.

### Trigger fields

Nested fields use **camelCase**, even though top-level tool options use
snake_case. Each trigger has `kind` plus only that kind's fields; unknown fields
are rejected. Use these shapes:

- `time`: required `at` as date parts or a date string, using the app-wide
  `timeZone` from `data/calendar.json` when omitted;
  optional `hour`, `minute`, `second`, `millisecond`, and `recurrence`. Missing clock
  fields default to zero. Recurrence uses the rule in
  [events and todos](events-todos.md#recurrence-options).
- `calendar`: required `event` (`created`, `updated`, `deleted`, `starting`);
  optional `query` and `minutesBefore` (0–43200, only for starting).
- `todo`: required `event` (`created`, `updated`, `completed`, `reopened`, `due`);
  optional `todoId`, `tags`, and `minutesBefore` (0–43200, only for due).
- `clara`: required nonempty `eventTypes` array of exact Core event names.
  Names must start with a lowercase letter and contain only lowercase letters,
  digits, dots, underscores, or hyphens. Do not invent an event that Core never emits.

Filter arrays contain strings and are bounded to 50 entries.

### Actions, authority, and templates

Each action has `kind` plus these fields:

- `record`: no additional fields; valid only with `authority:"observation"`.
- `notify`: required `title` (up to 160 characters), `body` (up to 4000).
- `todo_create`: required `title` (up to 500); optional `description` (up to 4000) and `tags`. It does not accept the full `todo_add` argument object.
- `ask_clara`: required `prompt` (up to 4000); produces a tool-free model
  answer and a notification, not an interactive chat or playbook run.
  `observation` records only; `recommendation` permits `notify` or `ask_clara`;
  `preparation` saves a proposed action; `confirmation` waits for approval;
  `execution` performs the action in Core.

Text templates may use `{{rule.name}}`, `{{event.occurredAt}}`, or payload fields
such as `{{event.title}}`. Nested payload paths are supported. Scalars become
text; scalar arrays join with commas; null becomes empty text. Missing or object
values leave their placeholder intact. Templates are not JavaScript and cannot
invoke tools. Use fields actually present in the selected event payload.

## Verification

Core coverage lives in [native automation tests](../packages/automations), [native tool tests](../packages/core/domains/tool_automation_invocation_test.go), and [HTTP tests](../packages/core/domains/automation_http_test.go). See [development](development.md) for the normal gates.

Time triggers use the shared [Go calendar engine](calendar-engine.md), including
its DST and recurrence-ending semantics. The UI exposes structured recurrence
controls and advanced filters; a raw JSON recurrence editor is not required.
