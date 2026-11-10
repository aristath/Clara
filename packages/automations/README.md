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

Go Core supplies configured profile discovery, private activity subscriptions and
native notification, todo and model integrations. Native timers refresh users,
expand schedules and drain the existing outboxes. Accepted model work and returned
results belong to the retained native execution provider; Core replacement observes
the original identity instead of submitting new inference. Model selection remains
in Clara's existing settings. There is no separate service or configuration path.

Each user's `automations/` directory retains its existing hashed collections,
checksummed metadata/payload envelopes, allocation state, writer ownership, and
pending publications. Shared filesystem and ordered JSON record handling come
from `packages/storage`; transactions and recovery belong to this package.

Tool invocations stage a rule mutation and its result together through `ruleStage`,
then retain the existing prepared envelope before publication. The Core invocation
receipt owns those tool continuations. Native execution publications retain the
same fixed record envelopes and returned result in the existing continuation before
commit. A replacement Core adopts unpublished frames before admitting later work.
Retries reuse their original IDs; completed canonical publications are recognized
without rewriting newer state. Directory identities and known record observations
cross replacement in the existing agenda checkpoint. No parallel journal or callback
mailbox is used. Returned effects are saved before a run advances; uncertain model
outcomes are not reissued.

Build using `npm run calendar:build`; run native race tests and vet using
`npm run automations:check`. `testdata/predecessor.json` was captured from the
TypeScript implementation at `23549eb1` using synthetic data. It covers rule/run
operations, filters, normalization, Unicode templates, outbox behavior, and the
exact final canonical files. Native fault and Core integration tests exercise interruption, corruption, restart,
and lost replies. Native tool tests also replace the actual Core process.

`testdata/execution-predecessor.json` compares action calls and complete run results
against captured TypeScript execution traces. Agenda schedule fixtures cover time,
DST, calendar and todo reminders. Native runtime and Core integration tests cover
timers, overlapping wakeups, independent sources, acknowledgement recovery,
returned and uncertain model results, and shutdown draining.
