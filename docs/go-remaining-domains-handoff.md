# Remaining domain clients and observability

M5.9 is complete. Runtime release
`e5a0ccbbd18f8e8729d6232d1e2b062c225666ae` is merged, pushed, built,
deployed and verified on `clara.local` on 2026-11-12.
Predecessor:
`df5f5746302cf02ff3d52fef33b58a3aa7b229db`.

## Application ownership

| Capability                                           | Current owner and change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Activity, replay, acknowledgements and subscriptions | Existing native activity bus and retained observations. Core now also produces startup and heartbeat events, including actual Go process and memory measurements.                                                                                                                                                                                                                                                                                                                                                       |
| Heartbeat settings                                   | Existing settings normalization and public-save recovery configure the single native producer. Startup cannot overwrite a newer published interval; shutdown stops the producer.                                                                                                                                                                                                                                                                                                                                        |
| Metrics and GPU power                                | Existing system-telemetry sampler starts from Go. Core exposes authenticated metrics and GPU-power control. Aggregate native model activity is sampled with the metrics; no retired Node activity counter is consulted.                                                                                                                                                                                                                                                                                                 |
| Diagnostics and tool catalogue                       | Core reads native playbook/instruction/tool owners. Temporary MCP inspection leases live and release inside the existing retained native MCP pool. Independent server failures retain useful partial status.                                                                                                                                                                                                                                                                                                            |
| Weather                                              | Retained native execution uses that same MCP pool. A cache per connection generation coalesces requests, checks observation age and future timestamps, expires stale results and retries failures. Core replacement does not create a second cache or connection owner.                                                                                                                                                                                                                                                 |
| URL summarizer                                       | Retained native execution sends the HTTP request to the independent Rust service. Original response bodies and failures remain in the existing physical receipt; lost Core replies do not repeat the request. Cancellation before dispatch prevents a request; after dispatch the original response remains available, matching the predecessor.                                                                                                                                                                        |
| Run views and history                                | Existing native conversation/live-run projections retain public/private filtering. Remaining TS history modules are data-only clients and types for current coverage.                                                                                                                                                                                                                                                                                                                                                   |
| Conversation startup recovery                        | Existing LiveRuns admission serializes startup recovery with new runs. Recovery preserves live run IDs, isolates damaged records and retries their repair at the original recovery time. Known unavailable directories cannot become empty completed recovery. The original intent and accepted result use the existing retained conversation-write receipt, so a lost Core reply can resume publication without rewriting recovered history. Healthy profiles can continue while another directory awaits publication. |
| Files, instructions, todos, events and cooking       | Existing workspace, instruction, agenda and Epicure owners already execute these operations in Go. Remaining used TS facades call those owners; no algorithms or stores are reimplemented. Obsolete TS filesystem record and atomic-publication implementations are removed.                                                                                                                                                                                                                                            |

The shared filesystem mechanics remain in `packages/storage`. Browser JavaScript,
independent MCP providers, the Rust URL service and inference backends retain
their existing roles. Remaining application lifecycle/supervisor retirement is
M5.10; this milestone does not claim full Node removal.

## Cleanup and coverage

Retired paths include Node heartbeat timers, telemetry startup/client wrappers,
weather and URL client modules, diagnostic/domain/conversation-context callbacks,
and the legacy activity-test, GPU-power and tool-catalogue handlers. Shared tool
profile labels have one JSON source used by Go and the remaining TS consumers.

Current native coverage exercises heartbeat lifecycle/settings, weather parsing,
freshness/coalescing/timeouts, MCP catalogue ownership, debug publication and
permissions, retained URL responses/cancellation, conversation recovery and shared
storage publication across processes. Existing native context coverage retains
weather rendering and optional-provider failure behavior. The real Node-absent
Core-loss fixture also exercises native heartbeat restart and accepted article
response retention. TS metrics recovery coverage reads the actual native HTTP
route after owner replacement.

Workstation checks passed across full and affected runs: native Core, conversations,
settings and storage race checks; native vet and filesystem checks; 2,550 application
checks and 166 active browser/API checks. One pre-existing browser/API check remains
skipped. The source includes the concurrent assistant Redo release `b2670f7de`.
The final predecessor, isolated, holistic and simplification reviews found no
issues on unchanged integrated tree `5343a0e3b824bc956b42d950487ca65dd916de63`.
The normal commit hooks passed; the committed runtime tree matches that reviewed
candidate.

## Release proof

The release includes concurrent chat-image grid and assistant Redo changes through
`b2670f7de`. Production built the exact pushed revision in its execution toolbox;
no automated tests or qualification workloads ran on the deployment host.

Native terminal/desktop admission paused on both owners. The handoff drained
accepted work, froze new public queue roots and preserved pending notices without
marking them complete or cancelling them to permit deployment. Original native
observations and accepted receipts were restored before Core startup. Canonical
data, configuration, customized workflows and independent services were preserved.

One brief read-only proof verified the running revision and artifacts, health,
public/interactive admission, native heartbeat and telemetry, tool catalogue,
MCP inspection, diagnostics and served assets. It started no model, tool or
notification work. Runtime probing stopped after successful verification.

This documentation closure requires no additional runtime restart.
