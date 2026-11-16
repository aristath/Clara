# Live chat runs and transport ownership

M3.5 is complete.

Go routes run mutations, transcript HTTP, activity SSE, WebSocket,
run views and inspector live projections through Go. Remaining Node callers use
data facades and retain only their physical model handles and M4/M5 callbacks.
Node retains scheduling and physical model handles, while Go owns live state and activity.

## Existing owners and callers

| Capability                                                          | Current implementation                                                              | Handoff requirement                                                                                                                            |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Live registration, active/recent lookup, text batching and steering | `conversations.LiveRuns`, retained model handles in `chat/run-state.ts`             | Native registrations and lifecycle; retained physical model handles must keep their exact user/run identity.                                   |
| Canonical assistant rows and durable run records                    | `conversations.Owner`, `chat_runs.go`                                               | Reuse the same writer and its existing create/flush/retry/split/finish transitions.                                                            |
| Model requests and turn events                                      | `llm/native-request.ts`, native `llm-response` child, `chat/turn-host.ts`           | Forward event data to the native live owner; do not redispatch inference while repairing publication. Broader chat orchestration remains M3.7. |
| Tool execution, saved results and acknowledgement                   | Native execution host; M3.6 result-recovery work                                    | Compose these owners. M3.5 does not duplicate their receipts, retry policy or resource leases.                                                 |
| Completion observers                                                | Compaction, follow-ups and voice replies                                            | Preserve notification after canonical completion in the run's user context, including cancellation and shutdown.                               |
| Live observations                                                   | Conversation effects, queue views, subconscious inspector, inner voice and autonomy | Replace direct mutable registry reads; unavailable native state must not become an absent run.                                                 |
| Activity ledger and run-event views                                 | Native activity ledger and run views; retained TS read facades                      | Preserve event envelopes, privacy, replay cursors, transient notifications and run-view behavior.                                              |
| Browser and HTTP transports                                         | Native HTTP/WebSocket producers; `chat/run-stream.ts` byte forwarding               | Preserve NDJSON, SSE and all five multiplexed WebSocket channels, replay/reset, acknowledgements, chunking, backpressure and observer cleanup. |
| Non-chat live producers                                             | Playbook streams, microphone and playback meters                                    | Keep the finite M4/M5 producer adapters; moving the shared transport must not remove their channels.                                           |

## Native ownership

`packages/conversations/live_runs.go` adds `LiveRuns` beside the existing
conversation writer. It owns per-run state, pending batches, steering, replay,
native observers and completion. The existing canonical chat transitions still
perform every durable message mutation. Per-run locks avoid holding the registry
lock during storage operations. Observer wakeups coalesce without discarding
canonical events.

Go-authored observations include accepted pending output and operation receipts.
They are retained before becoming visible to observers. The retention callback
runs outside the run lock so a surviving-host callback can inspect native state.
Observation versions prevent late acknowledgements from rolling back a newer
published snapshot. Replacing the Go owner detaches its timers without cancelling
the surviving inference request. Closing application admission still allows
pending completion and storage recovery.

`Snapshot(user, run)` distinguishes an absent identity from an unavailable
observation. Cancellation addresses the original user/run pair rather than
whichever run subsequently occupies the session.

`packages/core/domains/live_activity.go` implements the native activity ledger.
It preserves the existing 5,000 retained envelopes and distinguishes those from
transient notifications. Replay attachment is atomic. SSE and internal consumers
retain their pending event references independently of replay expiry; a lagging
WebSocket resets its cursor against the bounded replay history. Disconnect cleanup
releases public observers. All concurrent producers share one sequence order.

Core's `live-runs` and `activity` private domain calls expose these owners through
the existing authenticated owner socket. Native run observations travel through
the existing `domainObservations` endpoint and restore before live operations.
The retained Node values are opaque native observations, without a second run
lifecycle evaluator. Core also has native transcript HTTP and
activity SSE producers. The public multiplexed WebSocket, run-list/detail endpoints and inspector live
phase/event projections now use these same native owners.

## Qualification

The focused native race checks cover canonical publication, independent observers,
lost replies, steering deduplication, split identity, retry checkpoints, retained
pending output across owner replacement, storage outages, shutdown recovery,
profile isolation, exact cancellation and out-of-order observation acknowledgements.
Activity checks cover replay/live continuity, privacy, transient delivery,
concurrent ordering, history expiry and disconnected-observer cleanup.

The full unit suite passed 3,742 tests, and all 164 browser cases passed,
including restart, reconnect and partial reply recovery. Actual Node CLI and
Go-owner replacement checks passed. Native inspector qualification compares 58
unchanged predecessor captures. Type checking and full source lint passed.

The latest source review restored deferred-steering activity, public HTTP and
WebSocket replay expiry, and forgiving invalid-cursor defaults. Native expiry
also releases retained physical model handles through the existing observation
endpoint. Deferred activity uses a stable publication identity across lost
retention replies; publication receipts are released after successful retirement.

After those repairs, a complete source review round against the pinned TS
predecessor, in isolation, across the application and for simplification found
no further issues on tree `5c461f7149e5f087eb724db41ac0e66b8f74d3a2`.
The normal Node 24.22.2 commit gate passed all-module Go race/vet/filesystem,
types/shared types, lint, formatting, documentation, production build, unit and
browser checks without changing that tree. The three unit skips and one browser
skip predate this work.

The retention callback boundary uses asynchronous native mutations so Node can
answer its data-retention callback; a synchronous Node mutation must not block
the callback needed to acknowledge that same mutation.

Recoverable publication failures keep accepted output pending until it can be
saved. A Go-only replacement reattaches to the surviving model handles; a new
physical model host settles abandoned runs as interrupted. Activity replay uses
the Go owner's instance, so its replacement uses the existing restart/reset
protocol. Transcript replay is restored from retained native observations.
