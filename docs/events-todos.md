# Events, todos, and the calendar

Events and todos are shared Clara records with separate stores. They are not
semantic memories, automation rules, or Android-only provider records.

## Events

[events/store.ts](../src/lib/server/events/store.ts) owns per-event JSON files
under `~/.clara/shared/events/`, grouped by stable numeric ID range.
See [event storage and migration](event-storage.md) for the layout, recovery and cutover.
An event has typed local date/time parts and an explicit IANA time zone,
all-day/timed semantics, optional recurrence, and metadata. Recurrence expansion
uses the current JSON rule contract; do not pass a display-formatted timestamp
or assume Unix seconds where a date-parts object is required.

Model tools are `event_item_add`, `event_item_change`, `event_item_remove`,
`event_item_show`, and `event_query`. Queries support text and recurrence-expanded
date ranges. Chat/user autonomy receive up to ten nearest past and ten upcoming
occurrences within two weeks as a separate Events context block.
Reminders, dated logs, birthdays, and schedules belong here rather than in
semantic memory. Schemas: [event tools](../src/lib/server/tools/events.ts).

## Todos

[todos/store.ts](../src/lib/server/todos/store.ts) owns shared per-task JSON files
under `~/.clara/shared/todos/`. Unarchived tasks live in `active/<id>.json`;
archived tasks live in `archived/<UTC-archive-year>/<id>.json`. Completion does
not archive a task. IDs remain stable when moving between directories.
Todos retain completion, description, priority, ordered tags, manual order,
due date/recurrence, reminders, and dependencies. Completing a todo with unfinished
dependencies fails instead of marking it done.

Tools are `todo_add`, `todo_change`, `todo_complete`, `todo_remove`, `todo_show`,
and `todo_query`. The [tool schemas](../src/lib/server/tools/todos.ts) define
structured due dates, recurrence, filters, and valid priority values.

`todo_query` and `GET /api/todos` return paginated results, defaulting to 100 and
allowing up to 500 tasks per page. Continue with `next_cursor` (tools) or
`nextCursor` (HTTP) as `cursor`, retaining the same filters. HTTP filters are
`q`, `done`, and `archived`; `display_q` retains the web UI's literal search,
and `related=1` includes the referenced dependency graph separately. Partial
read warnings are explicit. The UI loads the active graph on entry, fetches
archived pages only on demand, and offers **Load more archived todos**.

See [todo storage and migration](todo-storage.md) for recovery and cutover.

## Combined calendar and phone providers

`GET /api/calendar` combines event occurrences and dated todo projections.
A todo appears as `todo:<id>` but remains a todo; completing it changes the original
record. Undated todos do not appear. CRUD uses `/api/events` and `/api/todos`,
not a duplicate mutable calendar store. See [the API inventory](api-routes.md).

[Android calendar linkage](android-calendar-linkage.md) distinguishes imported
`device_only` events from bidirectionally `linked` Clara events. Provider IDs own
linkage identity; titles/times do not. Purging imported provider data preserves
linked Clara events and never deletes Android originals. Dated todos are not
copied into Android's CalendarProvider.

Time/calendar/todo [automations](automations.md) consume stable event identities.
Android reminders use local scheduling and explicit opt-in, independently of a
permanent Core connection. See [Android product goals](android-goals.md).
