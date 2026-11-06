# Todos

Go owner of Clara's shared task store: task edits, dependencies, recurrence
successors, search, cursor paging, atomic file storage, recovery and automation
outbox receipts. The TypeScript adapters expose the existing Core methods and
wake the existing automation scheduler/dispatcher. HTTP, model tools and the web
UI retain their contracts.

Storage remains `~/.clara/shared/todos/` with the same canonical JSON records,
archive directories, allocation state, unfinished operations and outbox files.
No data conversion is required. See [todo storage](../../docs/todo-storage.md).

Dates and recurrence use [go-calendar](../calendar) and the existing
`data/calendar.json`. The package has no environment-based configuration.

```sh
npm run todos:build
npm run todos:check
```

The Go Core application embeds the [`agenda` package](../agenda/agenda.go),
which owns one todo engine alongside events, calendar synchronization and
native automation decisions. HTTP and tool application policy also run in Go.
Remaining Node callers use the private Core socket through a data-only adapter;
they do not start another store process. Their execution callbacks and wake
subscriptions remain with the existing host until M3/M5.

`npm run todos:build` builds the separate `.bin/calendar` calculator, whose
process isolation keeps recurrence cancellation effective. Original directory
and record observations are retained with Core's existing opaque handoff state.
An unavailable known store or record cannot become a fresh empty collection
when the Go owner is replaced. Canonical operation journals retain accepted
writes and outbox receipts; no additional persisted format is introduced.

Library callers use `NewEngine().Run(request)`. The engine serializes file access
and retains pending recovery state, releasing its lock during date calculations.
Updates recheck revisions and dependencies before committing. Use one owning
engine per store, as with the predecessor's owning Core process.

Requests provide `directory`, `op` and operation fields. Date operations also
provide the `calendarConfig` path. Supported task operations are `create`,
`update`, `delete`, `get`, `successor`, `query`, `queryResult`, `page`
and `matchesMany`. Outbox operations are `enqueue`, `has`, `pending`, `nextAttemptAt`,
`delivered`, `failed` and `prune`. Core supplies `now` in milliseconds so the
caller and file owner use the same clock; direct callers may omit it.

`testdata/predecessor.json` contains requests and results captured from the
TypeScript implementation at `667b0afc`, before replacement. The comparison
normalizes generated UUIDs only. Full-store reads use `query` with
`options: {"archived":"all"}`; the captured expected results are unchanged.
Native tests additionally exercise interrupted
publication, recurrence, archive moves, deletion, concurrent revision changes,
file permissions, external edits, corrupted records and delivered-event replay.

The browser/component and generic bridge regressions use `.bin/test-todos`,
built only by `core:test-build`. That fixture command refuses stores outside the
temporary directory. It is not an application writer or a production build target.
Application recovery tests restart the actual disposable Go Core owner.
