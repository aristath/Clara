# Autonomy, follow-up and inner-voice runtime handoff

Status: **complete and deployed**. Runtime revision `61f233fd` is pushed, built
and verified on `clara.local`. The four clean reviews cover integrated tree
`fa85e211`, including main's recent-history, recalled-memory cleanup and test
cleanup. The TS comparison baseline is `3f020c05`.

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

Full local verification at integrated tree `81f0e84f` passed native race/vet,
docs/types/shared checks, **2,865 application tests** and **166 browser tests**
with one existing browser skip. The final recalled-memory integration passed
native recall/thinking race checks, Core vet, 49 affected TS checks and the actual
Node-unavailable Core process-loss check. All four reviews were then clear on
`fa85e211`; normal commit hooks passed without repeating green behavioral suites.

Current behavioral and recovery tests remain in the native suites.

## Quiescence and ownership handoff

Native startup starts the thinking timers. `quiesce-background` stops future
admissions and drains accepted cycles/thoughts and ordinary follow-up invocations,
including their receipt cleanup. Replacement detaches local observers; accepted
physical work stays with the native execution lifetime. `resume-background`
restarts the application pumps after an abandoned handover.

## Production release

The exact pushed revision `61f233fd` was built on the deployment host with matching
native libraries on the host and in the execution container. Automated tests and
qualification workloads ran only on the workstation.

The first cutover waited for idle owners, preserved accepted work and transferred
existing authentication, filesystem and calendar observations before Core startup.
Existing service overrides, workflows, Songya and inference configuration were
preserved.

One brief verification passed loaded Core/execution binaries, the fresh matching
Node helper, health, open admission (malformed input returned 400), the native
private inspector, native work reads and served assets.
It admitted no probe work and requested no thought, message or notification
generation.
Runtime probing stopped immediately afterward.

M5.3–M5.10 and the remaining M6/M7 items are outside this release.
