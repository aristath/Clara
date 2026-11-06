# Automations

Go implementation of Clara's existing automation rules and durable decisions.
The package owns rule normalization, trigger matching, templates and action
previews, frozen run snapshots, approvals/denials/cancellation receipts, cooldowns,
history and retention, event outbox state, effect intents/results, scheduling,
event dispatch, execution coordination, recovery and shutdown draining. The current files, identifiers, API/tool shapes, and user ownership are
preserved.

The package runs inside the Go Core application through `packages/agenda`. Scheduling reads the existing Go todo and
calendar owners through that coordinator; it does not open additional writers for
their data. Date normalization and recurrence calculations use the calendar
package and the timezone in `data/calendar.json`.

TypeScript adapters supply user contexts, activity subscriptions and calls to
the existing notification, todo and model integrations. Native timers refresh
users, expand schedules and drain the existing outboxes. The existing Node execution host invokes integration
callbacks through the private Core transport; returned results are saved before
acknowledgement, including after a lost reply. Model selection remains
in Clara's existing settings. There is no separate service or configuration path.

Each user's `automations/` directory retains its existing hashed collections,
checksummed metadata/payload envelopes, allocation state, writer ownership, and
pending publications. Shared filesystem and ordered JSON record handling come
from `packages/storage`; transactions and recovery belong to this package.

Tool invocations stage a rule mutation and its result together through `ruleStage`,
then retain the existing prepared envelope before publication. The Core invocation
receipt owns those tool continuations. Other callback transactions still use their
existing adapter. Directory identities and known record observations cross owner
replacement in the existing agenda checkpoint, without adding stored records.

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

`testdata/execution-predecessor.json` compares action calls and complete run results
against captured TypeScript execution traces. Agenda schedule fixtures cover time,
DST, calendar and todo reminders. Native runtime and Core integration tests cover
timers, overlapping wakeups, independent sources, acknowledgement recovery,
returned and uncertain model results, and shutdown draining.
