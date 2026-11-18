# Todo storage

The standalone [Tasks app](https://github.com/aristath/todo-app) owns task storage,
recovery, dependencies, recurrence, reminders and its web UI. Its JSON configuration
selects the authoritative `storeDirectory`; no task files are copied by Clara.

Clara connects through [`packages/todos`](../packages/todos/README.md), using
`~/.clara/todo-app.json` with the app's base `url` and private `token`.
The task service fixes its own store path. Clara's agenda, native HTTP handlers,
tools, calendar projections and automation receipts use that same service.

Task records remain canonical JSON in `active/<id>.json` or
`archived/<UTC-year>/<id>.json`. Completion and archive are independent.
The app owns atomic operation journals, stable creation receipts, recurrence
successors, reciprocal dependency links and automation delivery receipts.
Unavailable or damaged data is never treated as an authoritative empty list.

Use the task app's UI, API or MCP to edit tasks. Do not run another writer against
its directory. See the standalone app README for configuration and recovery.
