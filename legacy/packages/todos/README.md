# Task app client

Clara's agenda, calendar projections, HTTP handlers, tools and automation consume
tasks through this HTTP client. The standalone [Tasks app](https://github.com/aristath/todo-app)
owns the engine, task records, dependencies, recurrence, recovery and web UI.
Clara does not write task files.

Configure `~/.clara/todo-app.json` with `url` (the application's base URL) and
`token`. The client calls authenticated `POST /api/engine`. It never automatically
retries an uncertain mutation. Unavailable connections remain errors; they do
not become empty task lists or local stores.

The `cmd/test-owner` command is a disposable fixture using the app-owned engine
and accepts only temporary directories. It is never an application writer or a
production build target. Workstation checks require the sibling `todo-app`
checkout, as declared by the Go module replacements.
