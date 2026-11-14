# Events, todos, and the calendar

Events and todos are shared Clara records with separate stores. They are not
semantic memories, automation rules, or Android-only provider records.

## Events

[The Go event store](../packages/calendar/store/store.go) owns per-event JSON files
under `~/.clara/shared/events/`, grouped by stable numeric ID range.
See [event storage](event-storage.md) for the layout, recovery.
An event has canonical local date/time parts in Clara’s application timezone,
all-day/timed semantics, optional recurrence, and metadata. Recurrence expansion
uses the current JSON rule contract. Date inputs accept date parts or common
date strings, including ISO timestamps and day-first dates. Unix seconds are
not a date input.

Model tools are `event_item_add`, `event_item_change`, `event_item_remove`,
`event_item_show`, and `event_query`. Queries support text and recurrence-expanded
date ranges. Chat/user autonomy receive up to ten nearest past and ten upcoming
occurrences within two weeks as a separate Events context block.
Use events for calendar entries, birthdays, and schedules. Remembered personal
facts may still carry dates in [memory](memory.md); storing a memory does not
schedule an event or reminder. Schemas: [event tools](../packages/core/domains/tool_registry.go).

### Exact event calls for Clara

Event and todo calls return their completed results. The item and occurrence shapes below describe completed results. Their descriptions and metadata remain available in automatic context.

Discover an event tool with `tools_list({"group":"events"})` when needed. For a timed appointment,
call `event_item_add` with:

```json
{
  "title": "Dentist appointment",
  "at": { "year": 2026, "month": 11, "day": 6, "hour": 10, "minute": 30, "timeZone": "Europe/Athens" },
  "duration": "PT1H"
}
```

`title` and `at` are required. Optional arguments are `description` (default
empty), `all_day` (default false), `duration` (default `PT0S`), `recurrence`
(default null), and `metadata` (default `{}`). `at` accepts date parts or a date
string such as `2026-11-06 10:30`, `06/11/2026 10:30`, or an ISO timestamp.
Outputs use Gregorian `year` 1–9999, `month` 1–12, `day` 1–31, optional clock
fields and the configured timezone. Numeric strings in date parts are accepted.

The `timeZone` setting in `data/calendar.json` applies throughout scheduling
(shipped as `Europe/Athens`). Omit per-item zones; explicit input zones/offsets
are converted. Blank zones use the app setting; UTC and the configured zone tolerate case and surrounding whitespace. Impossible dates still need correction.
Concrete times in a DST gap shift forward; ambiguous times choose the earlier
instant. Extra input fields do not cause rejection.

Use a full date for a concrete appointment. For a birthday with no known year,
`at: {"month":5,"day":12}` is supported with a simple yearly recurrence
`{"@type":"RecurrenceRule","frequency":"yearly"}` and no count/until or date
filters. Do not invent a birth year. Duration is an ISO 8601 duration such as
`PT30M`, `PT1H30M`, or `P1D`; `30m` and `1h30m` are also accepted. A zero-duration all-day
event projects as one day; a zero-duration timed event is an instant.

Creation returns `data.item.id`, a numeric event-item ID. Read it with
`event_item_show({"id":123})`. `event_item_change` takes that `id` plus the
supplied event fields; omitted fields stay unchanged. A supplied `at` or
`metadata` replaces that object rather than merging selected keys. Read first
and preserve unrelated metadata. Set `recurrence: null` to
remove recurrence, `description: ""` to clear text, or `duration: null` to reset
to zero. `event_item_remove({"id":123})` deletes the whole event/series, not one
recurrence occurrence. These IDs are examples; use the ID actually returned.

Find stored items by text with `event_query({"query":"dentist"})`, or expand
occurrences by supplying both date-part bounds:

```json
{
  "from": { "year": 2026, "month": 11, "day": 1, "timeZone": "Europe/Athens" },
  "to": { "year": 2026, "month": 11, "day": 30, "timeZone": "Europe/Athens" }
}
```

The JSON above is an `event_query` call; optional `query` can narrow it. Text-only
queries return `data.items`. Range queries return `data.occurrences`, each with
`item_id` for its source event, and an empty `items` array. Both bounds are
required for ranges; omitted time parts mean start-of-day for `from` and
end-of-day for `to`. Check `warnings` and `truncated` before claiming complete
coverage. Range queries accept a positive `limit` and a `cursor`. Follow the returned
`next_cursor` with the same query and bounds until it is null. The configured
page size is a default, not a total-result cap.
Whole-series edits use the source item ID, never a generated calendar display ID.

### Recurrence options

Events and todos share the same structured rule format. The normalizer supplies
`"@type":"RecurrenceRule"` when omitted. `frequency` is one of `yearly`, `monthly`, `weekly`,
`daily`, `hourly`, `minutely`, or `secondly`. Optional `interval` is a positive
integer, default one. For example, every Monday and Wednesday:

```json
{
  "@type": "RecurrenceRule",
  "frequency": "weekly",
  "byDay": [
    { "@type": "NDay", "day": "mo" },
    { "@type": "NDay", "day": "we" }
  ]
}
```

This is a `recurrence` value, not a complete add call. Weekday codes are
`mo`, `tu`, `we`, `th`, `fr`, `sa`, `su`. A `byDay` entry can use nonzero
`nthOfPeriod`, such as `2` for the second Wednesday or `-1` for the last one
in a monthly pattern. Other options are `firstDayOfWeek`, `byMonth` (strings
`"1"`–`"12"`), `byMonthDay`, `byYearDay`, `byWeekNo`, `byHour`, `byMinute`,
`bySecond`, and `bySetPosition`. Day/week/position filters accept negative
indices from the end and reject zero. Use the revealed schema's numeric ranges.
Use positive `count` or local `until: "YYYY-MM-DDTHH:mm[:ss]"` (common date
strings are also accepted). Supplying both ends the series at whichever comes
first. Empty filters are omitted. `rscale` supports only `gregorian`; `skip` supports only `omit`.
Use full year/month/day anchors for other recurrence patterns.

Native event fields support `inclusion_rules`, `additional_dates`, `excluded_dates`,
`exclusion_rules`, and `exceptions`. Inclusion rules form a union with `recurrence`,
with overlapping dates appearing once. Date lists accept the same date input
formats. Each exception identifies `original_start` using the
`original_start_epoch_ms` returned by an occurrence query. A missing/null
`replacement` cancels it; a replacement supplies `title`, `at`, and optional
`description`, `all_day`, `duration`, and `metadata`. A replacement cannot itself
repeat. Lists are replaced as a whole; remove an exception entry to restore its
original occurrence. HTTP and stored fields use camelCase equivalents.

These fields are available through the calendar editor as ordinary controls.
The calendar supports editing a whole series or one occurrence, cancelling a
selected occurrence, and restoring edited occurrences. Its advanced editor also
lets you restore cancelled occurrences. All scheduling editors expose the same
recurrence filters and endings. [Calendar sync through Evolution](calendar-sync.md)
imports and exports selected calendars, including edits and deletions. Unrelated
stored metadata is retained.

See [calendar calculations](calendar-engine.md) for DST/count behavior, duration
semantics, paging, configuration, and the independent Go package.

## Todos

The standalone [Tasks app](https://github.com/aristath/todo-app) owns task records.
Clara uses its [HTTP client](../packages/todos/README.md); storage is selected by
the app’s `storeDirectory` configuration. Unarchived tasks live in `active/<id>.json`;
archived tasks live in `archived/<UTC-archive-year>/<id>.json`. Completion does
not archive a task. IDs remain stable when moving between directories.
Todos retain completion, description, priority, ordered tags, manual order,
due date/recurrence, metadata and dependencies. Completing a todo with unfinished
dependencies fails instead of marking it done.

Tools are `todo_add`, `todo_change`, `todo_complete`, `todo_remove`, `todo_show`,
and `todo_query`. The [tool schemas](../packages/core/domains/tool_registry.go) define
structured due dates, recurrence, filters, and valid priority values.

`todo_query` and `GET /api/todos` return paginated results, defaulting to 100 and
allowing up to 500 tasks per page. Continue with `next_cursor` (tools) or
`nextCursor` (HTTP) as `cursor`, retaining the same filters. HTTP filters are
`q`, `done`, and `archived`; `display_q` retains the web UI's literal search,
and `related=1` includes the referenced dependency graph separately. Partial
read warnings are explicit. The UI loads the active graph on entry, fetches
archived pages only on demand, and offers **Load more archived todos**.

See [todo storage](todo-storage.md) for recovery.

### Exact todo calls for Clara

`todo_add` requires only a nonempty `title`. Optional inputs are `description`,
`priority` (`low`, `normal`, `high`, `urgent`; default normal), `tags` (string
array), `dependency_ids` (numeric task-ID array), `due_at` (date-parts object or
null), `recurrence` (the rule described above or null), and `metadata` (object).
New tasks start unfinished and unarchived. For example:

```json
{
  "title": "Book the appointment",
  "priority": "high",
  "tags": ["health"],
  "due_at": { "year": 2026, "month": 11, "day": 2, "timeZone": "Europe/Athens" }
}
```

`due_at` requires `year`, `month`, and `day`, with optional hour/minute/second
and IANA `timeZone`. It is not an ISO string, epoch value, or event `at` field.
`recurrence` requires a due date. No direct `reminder` or `sort_order` input is
exposed by the model tools; HTTP and UI fields have their separate contracts.

Creation/show/change results contain `data.item`, including `id`, `done`,
`dependency_ids`, due/recurrence information and archive timestamps. Call
`todo_show({"id":123})` before changing an unfamiliar task. `todo_change` accepts
the same supplied fields plus `done` and `archived`; omitted fields stay intact,
arrays and supplied metadata replace their values. Use `tags: []` or
`dependency_ids: []` to clear a list, `due_at: null` to clear its date, and
`recurrence: null` to remove its repeating rule. Removing a required due date
while keeping recurrence is invalid.

`todo_complete({"id":123})` marks done; `done: false` reopens it. Completion
does not archive. A recurring completion can create its next task; inspect
`data.next_item` instead of creating a duplicate manually. Dependency IDs must
exist, cannot include the same task, and cannot form a cycle. Finishing a
blocked task fails until its dependencies are complete. `todo_remove` with `id`
deletes the task and cleans its dependency relationships.

`todo_query({"done":false,"archived":"active","limit":100})` lists unfinished
active tasks. Omitted `done` includes both completion states; `archived` defaults
to `active`, with alternatives `archived` and `all`. Optional `query` matches all
its keyword tokens across task fields. Results contain `data.items`,
`data.next_cursor`, and `data.warnings`; keep filters and limit when continuing
with `cursor`. This is a cursor, not a numeric offset or a memory-query page.

## Combined calendar

`GET /api/calendar` combines event occurrences and dated todo projections.
A todo appears as `todo:<id>` but remains a todo; completing it changes the original
record. Undated todos do not appear. CRUD uses `/api/events` and `/api/todos`,
not a duplicate mutable calendar store. See [the API inventory](api-routes.md).

Time/calendar/todo [automations](automations.md) consume stable event identities.
Saving an event or task creates its record; it does not establish that a
notification was scheduled or delivered. Configure the appropriate automation
settings and inspect that action's outcome when a reminder
is requested.

HTTP event/todo objects use camelCase (`allDay`, `dueAt`, `dependencyIds`), while
the tools above use snake_case (`all_day`, `due_at`, `dependency_ids`).
`GET /api/calendar?from=<epoch-ms>&to=<epoch-ms>` accepts safe-integer
millisecond bounds or date strings. Both endpoints are required for ranges.
Date strings use the configured application timezone; a date-only upper bound
includes that whole day. Optional `q` filters entries. Calendar responses report
`entries`, `truncated`, `nextCursor`, `timeZone`, and any warnings. Events and
dated todos share the same ordered pages.
Follow `nextCursor` using `cursor` and the same range/query. There is no fixed
query-span cap. The UI provides date-range controls and a Manage events list
for series that currently have no visible occurrences.
