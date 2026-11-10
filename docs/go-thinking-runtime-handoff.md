# Autonomy, follow-up and inner-voice runtime handoff

Status: **implementation and qualification in progress; not released**.
M5.2 remains unchecked in the [roadmap](go-migration-roadmap.md).
The immutable TS comparison baseline is `3f020c05dc3734816035b4da5c181622a475782c`.
The isolated implementation is committed as `b12e7b55`. Integration includes
main through `ab7ccbf5`, preserving its recent-history context, recalled-memory
cleanup and test cleanup. Integrated reviews, checks and deployment remain pending.

## Ownership

| Responsibility                                                                | Owner                                        |
| ----------------------------------------------------------------------------- | -------------------------------------------- |
| Schedule/rest decisions, fairness, session rotation, topics                   | `packages/conversations`                     |
| Source-bound private creation/return/resume/pause/archive                     | `packages/conversations`                     |
| Follow-up eligibility, delay, claims, privacy and cancellation                | `packages/conversations`                     |
| Application timers, active profiles, busy/history facts, ordinary chat launch | Go Core `domains/thinking_*.go`              |
| Ordinary chat interpreter, permissions, context and model selection           | Existing Go chat/context/response/job owners |
| Accepted physical model stream, raw events, tool handles and resource leases  | Existing native execution lifetime           |
| Canonical writes and shared filesystem mechanics                              | Existing domain owners and shared storage    |
| Remaining voice/device/SOUL/Songya application work                           | The respective unfinished roadmap items      |

There is one timer owner for each migrated responsibility. Native wake channels
coalesce settings, topic, live-run and agent-work changes. Future schedules do not
scan busy history. New admissions use current configured profiles; quiet periods
include normal physical history and retain unavailable known profiles/files as
unavailable rather than idle. Private/system-notification histories do not reset
normal-chat quiet periods. Terminal empty/error/cancelled/interrupted turns do.

Autonomy uses one serial lane across generic, topic and user scopes. Directed
private thoughts do not share autonomy's quiet-period gate. Follow-up countdowns
start after the complete originating turn, jobs and delivery. All three use the
ordinary native chat implementation and canonical records.

## Accepted work and recovery

Existing opaque invocation observations retain the original background run/body,
interpreter checkpoint, source identity and returned outcomes. This adds no
parallel store or journal. Native model requests keep their original physical
identities and stream receipts while Core is replaced. Stable publication receipts
prevent replayed raw events from duplicating canonical text/tool results.

Retain the next interpreter checkpoint before acknowledging immediate tools or
physical requests. Lost cleanup replies retry the same checkpoint; they do not
fail useful accepted work or start replacement inference. Retain terminal outcomes
before canonical finish and release physical receipts/leases afterward. A stale
Core cannot replace a newer execution host's retained continuation or drop an
accepted outcome.

Private continuation admission checks the canonical active thought's exact user,
run and final-assistant anchor. Public new-thought admission still rejects private
and other internal chats. Source validation, inherited permissions, request-only
contribution anchors and private archival use the existing native owners.
An unavailable source/continuation defers only its own identity; healthy scopes
continue. Returning a thought creates no visible source response or notification.

Native conversation change/read-state publication and recall warming no longer
wait for Node change subscribers. Native chat creation selects the recipient's
canonical directory. Remaining physical voice reconciliation receives bounded,
coalesced privacy/deletion wakes. Explicit listening settings still reconcile
with their actual voice owner. Editor initialization and unfinished service/device
adapters remain outside this migration.

## Retirement and assertion transfer

Removed production TS autonomy service/scheduler, inner-voice service, follow-up
timers/completion subscription and local agent-busy bookkeeping. Startup, settings,
control and topic tools no longer start or reload those Node timers.

Useful low-level native query adapters are explicitly `*.test-support.ts`;
they have no production callers or timers. The follow-up test driver collects
native plans and captured request bodies. It contains no scheduling policy,
profile polling or lifecycle. The old coordinators are not kept as test support.

| Previous coverage                                    | Native or retained contract coverage                                                                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Autonomy timer ordering/fairness/rest/restart        | `autonomy_scheduler_test.go`: current fairness, busy, rest, cancellation and recovery assertions                                                            |
| Generic/topic prompts                                | Native prompt assertions for local time, scope and whole-cycle rest; current canonical topic/session/rest tests                                             |
| User eligibility and notification context            | Native events-only wake, five newest per-account notices, no generic agenda replay, actual user chat/model/session reuse                                    |
| Busy/disablement/discovery                           | Native chat/inner work, quiet boundaries for terminal empty turns, unavailable known history, active profiles, disabled work and healthy-scope discovery    |
| Whole-cycle completion                               | Actual streamed rest tool, held continuation, minimum/rest deadlines and explicit cancellation                                                              |
| Private service lifecycle                            | Actual repeated generations under foreground work, pause/history retention, source removal, failed-frame isolation and selected source-bound return/archive |
| Follow-up scheduler                                  | Actual native timer waits for the originating tool continuation, launches once without a browser, and drains its accepted ordinary chat during quiescence   |
| Existing follow-up/source/privacy/recovery contracts | Current native-plan callers and native conversations queue/follow-up tests                                                                                  |
| Node subscriber callbacks                            | Native bounded wake/read-state assertions and held legacy-observer test                                                                                     |
| Interruption and accepted effects                    | Actual Core process kill with Node absent; retained stream/result/write-tool and lost model-ACK fault tests                                                 |

The baseline run records 238 passing TS contracts and one existing opt-in skip.
After retirement, the focused native-caller/TS contract run records 278 passing
checks and one existing opt-in skip across 26 files. These counts describe
specific historical runs, not final release gates or a clean review round.
Following main’s test cleanup, historical replay fixtures stay outside the shipped
source; current behavioral and recovery assertions remain in the native suites.

Full normal gates, four clean reviews of the same integrated candidate,
current-main reconciliation and release are pending.

## Quiescence and first cutover

Native startup starts the thinking timers. `quiesce-background` stops future
admissions and drains accepted cycles/thoughts and ordinary follow-up invocations,
including their receipt cleanup. Replacement detaches local observers; accepted
physical work stays with the native execution lifetime. `resume-background`
restarts the application pumps after an abandoned handover.

The M5.1 predecessor still has Node thinking timers. Stop its old Node owner at
a verified idle boundary before activating native thinking. A Core-only upgrade
with that old helper alive would create duplicate timer owners. Pause native
live-run admission without aborting existing runs, reconcile canonical work and
physical observations, stop old owners, transfer the existing guards/receipts and
activate the exact committed build. Follow [operations](operations.md).

The isolated implementation commit is recorded above. No M5.2 push, deployment,
live verification or cleanup is claimed here.
Record the final review candidate, gates, revisions, first-cutover proof and
task-owned cleanup before marking the milestone complete.
