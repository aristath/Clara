# Automations

Go implementation of Clara's existing automation rules and durable decisions.
The package owns rule normalization, trigger matching, templates and action
previews, frozen run snapshots, approvals/denials/cancellation receipts, cooldowns,
history and retention, event outbox state, effect intents/results, and schedule
planning. The current files, identifiers, API/tool shapes, and user ownership are
preserved.

The package runs inside `.bin/agenda`. Scheduling reads the existing Go todo and
calendar owners through that coordinator; it does not open additional writers for
their data. Date normalization and recurrence calculations use the calendar
package and the timezone in `data/calendar.json`.

TypeScript adapters keep application timers, user contexts, activity
subscriptions, asynchronous callback coalescing, shutdown draining, and calls to
the existing notification, todo, and model integrations. Model selection remains
in Clara's existing settings. There is no separate service or configuration path.

Each user's `automations/` directory retains its existing hashed collections,
checksummed metadata/payload envelopes, allocation state, writer ownership, and
pending publications. Shared filesystem and ordered JSON record handling come
from `packages/storage`; transactions and recovery belong to this package.

For callback transactions, Go prepares fixed record envelopes and the adapter
retains them with the callback's result before publication. Commit retries reuse
those envelopes. A replacement worker adopts retained unpublished writes before
processing later requests, preserving duplicate suppression and IDs. Native
recovery waits while a synchronous callback transaction is staged or awaiting its
first commit. Returned effects are saved before a run advances; uncertain model
outcomes are not reissued.

Build using `npm run calendar:build`; run native race tests and vet using
`npm run automations:check`. `testdata/predecessor.json` was captured from the
TypeScript implementation at `23549eb1` using synthetic data. It covers rule/run
operations, filters, normalization, Unicode templates, outbox behavior, and the
exact final canonical files. Native fault tests and the existing TypeScript
integration tests exercise interruption, corruption, restart, and lost replies.
