# Core automations

Current automations are structured rules in the active user's server-owned `automations/` files.
See [storage, recovery and migration](automation-storage.md).
[Playbooks](playbooks.md) provide executable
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

## Writing and maintaining rules with tools

Add/change/archive default to async; query/history default to wait. For an edit
sequence needing the saved ID or revision, include
`"_execution":{"mode":"wait"}` in that write call. Otherwise first retain
`data.job_id` and wait/inspect it through [tool jobs](tool-jobs.md). The
`data.rule` and history fields below describe completed results, not the initial
job acknowledgement. Do not edit a rule using an accepted job ID as its rule ID.

Discover the relevant tool with `tools_list({"group":"automations"})`. `automation_add` requires `name`,
`trigger`, `action`, and `authority`; the JSON above is its argument object.
Optional top-level arguments are `enabled` (default true), `device_id` (paired
numeric device ID or null), `cooldown_minutes` (integer 0–43200, default 0),
and `retention_days` (integer 1–3650, default 90). Names are limited to 160
characters. Creation returns `data.rule`, including its string UUID `id` and
numeric `revision`. A rule record is not proof its future action ran.

Use `automation_query({"archived":"active"})` to read current `data.rules`.
Optional `query` is a case-insensitive substring of name, trigger, or action;
`archived` accepts `active` (default), `archived`, or `all`. Optional `device_id`
filters to that device's rules. There is no `automation_show` tool or query ID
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
queued by Core, not that a person saw it. History IDs identify runs, not rules.
Open decisions and approval/denial/cancellation are available in the web UI and
HTTP routes; these five model tools do not grant approval themselves.

### Trigger fields

Nested fields use **camelCase**, even though top-level tool options use
snake_case. Each trigger has `kind` plus only that kind's fields; unknown fields
are rejected. Use these shapes:

- `time`: required `at` with `year`, `month`, `day`, and IANA `timeZone`;
  optional `hour`, `minute`, `second`, and `recurrence`. Unlike an event's date,
  automation time requires a zone. If specifying minutes include hour; if
  specifying seconds include hour and minute. Recurrence uses the rule in
  [events and todos](events-todos.md#recurrence-options).
- `calendar`: required `event` (`created`, `updated`, `deleted`, `starting`);
  optional `query`, `calendarIds`, and `minutesBefore` (0–43200, only for starting).
- `todo`: required `event` (`created`, `updated`, `completed`, `reopened`, `due`);
  optional `todoId`, `tags`, and `minutesBefore` (0–43200, only for due).
- `notification`: required `event` (`posted`, `updated`, `removed`);
  optional `packageNames`, `channelIds`, `categories`, and `query`.
- `location`: required `transition` (`enter`, `exit`, `dwell`) and place UUID
  `placeId`. Use an existing configured place, not a name or coordinates.
- `activity`: required `transition` (`enter`, `exit`) and nonempty `activities`
  from `stationary`, `walking`, `running`, `cycling`, `driving`.
- `charging`: required `state` (`connected`, `disconnected`), optional
  `batteryPercent` (0–100).
- `connectivity`: required `state` (`online`, `offline`); optional nonempty
  `networkTypes` from `wifi`, `cellular`, `ethernet`, `vpn`, `other`.
- `health`: required `event` (`created`, `updated`) and nonempty `recordTypes`
  containing supported Health Connect record IDs; use the revealed schema.
- `clara`: required nonempty `eventTypes` array of exact Core event names.
  Names must start with a lowercase letter and contain only lowercase letters,
  digits, dots, underscores, or hyphens. Do not invent an event that Core never emits.

Filter arrays contain strings and are bounded to 50 entries. Phone trigger
kinds and `phone_command` actions require an available owned device; omitting
`device_id` resolves the phone through the normal device selection rules.
Pass the intended device explicitly when several are paired. `device_id:null`
removes a device binding only when neither trigger nor action requires a phone.

### Actions, authority, and templates

Each action has `kind` plus these fields:

- `record`: no additional fields; valid only with `authority:"observation"`.
- `notify`: required `title` (up to 160 characters), `body` (up to 4000);
  optional `destination` (default `AUTOMATION`).
- `todo_create`: required `title` (up to 500); optional `description` (up to 4000) and `tags`. It does not accept the full `todo_add` argument object.
- `ask_clara`: required `prompt` (up to 4000); produces a tool-free model
  answer and a notification, not an interactive chat or playbook run.
- `phone_command`: required `request` using the selected command's schema.
  It uses camelCase, not the phone tool's snake_case arguments. In particular,
  alarm requests use `minutes` and `days`; contact create/edit uses `draft`.
  Read the selected request variant from the discovered schema.

`observation` records only; `recommendation` permits `notify` or `ask_clara`;
`preparation` saves a proposed action; `confirmation` waits for approval;
`execution` performs the action. Phone execution is further restricted:
only `flashlight_set`, `volume_adjust`, and `media_control` support direct
execution authority. Other phone commands require a governed approval flow.
Rule authority never replaces device permissions or consent.

Text templates may use `{{rule.name}}`, `{{event.occurredAt}}`, or payload fields
such as `{{event.title}}`. Nested payload paths are supported. Scalars become
text; scalar arrays join with commas; null becomes empty text. Missing or object
values leave their placeholder intact. Templates are not JavaScript and cannot
invoke tools. Use fields actually present in the selected event payload.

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
