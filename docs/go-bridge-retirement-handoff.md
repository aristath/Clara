# Native bridge retirement

M7.3 is in progress.
Pinned TS predecessor: `938f8a3a8ae186e9b039732395dc30919614aa83`.
All four source reviews are clear on the unchanged candidate recorded in the
workstation review evidence. Integration and release are not yet complete.

## Ownership and removal

Go Core already owns the shipped application. This change removes obsolete
TS test/operator facades and their transports without creating another runtime.

| Retired boundary                                                                                                                     | Current owner and callers                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node FIFO/stdio supervisors, inline worker, `go-engine`, `domain-client`, `execution-client`, worker scripts and owner-client script | Core and its retained executor call native owners directly. The duplicate TS continuation, observation and recovery policy is removed.                                               |
| Auth/settings/identity/instructions/workspace/agenda/domain engines and projections                                                  | Existing Go packages and Core HTTP/tool handlers retain authorization, canonical writes, defaults and recovery.                                                                      |
| Chat context, response calculations, transcript/result/checkpoint and queue facades                                                  | Native conversations, chat-context and llm-response owners serve Core and its model/tool loops directly. Unused calculation selectors and command hosts are removed.                 |
| Media query framing, private framed uploads/file streaming and catalogue watcher commands                                            | The existing media owner handles public uploads/serving, owned handles and publication. Pure conversion policy and video configuration are direct calls.                             |
| Multi-root fixture owner, module-loader interception and obsolete API/tool execution fixtures                                        | Real disposable Go application/executor fixtures and native current-behavior tests retain useful assertions. No test-only second application owner or Node policy evaluator remains. |
| Unused cooking QA client and stale build targets                                                                                     | Removed with their retired imports. The validation-only playbook client uses the existing authenticated API.                                                                         |

MCP's native server accepts typed requests and returns native replies rather
than wrapping an in-process call in a removed stdio envelope. Cancellation,
readiness, selected-generation leases and uncertain outcomes stay with that
same owner. MCP reconciliation reuses the existing workspace expansion, so
startup and settings changes resolve the same paths as direct native callers.
Persisted settings remain unchanged.

Media reuse refreshes authored catalogue metadata before selecting an existing
identity. Removing a Node watcher must not allow a stale metadata view to
allocate another asset or select an edited identity incorrectly.

Resource admission checks the inventories registered with its existing job
host. An unavailable profile still prevents that host from admitting shared
resources; an unrelated owner's cached inventory cannot block healthy queues.
The native isolation/repair regression reproduces the earlier global-cache
failure and preserves the same-host guard and automatic recovery assertions.

No new store, queue, journal, scheduler, generic RPC layer or fallback backend
is introduced. Shared filesystem mechanics remain with storage.

## Retained tooling and protocols

- Browser JavaScript remains presentation and interaction code under `apps/clara-ui`.
- Node/npm, Vitest, Playwright, Vite and required third-party packages retain
  their actual browser/build/test roles.
- Remaining TS sources provide controlled model/tokenizer responses, disposable
  native fixtures, real browser checks, independent Songya integration and passive
  special-number encoding. They own no application decisions or recovery loops.
- `test-core-owner` serves one disposable executor root and narrowly scoped
  library/helper utilities needed by current browser and editable-JavaScript tests.
  Fixture inspection uses ordinary asynchronous HTTP without worker threads,
  synchronous application RPC, replay or retained Node state.
- Calendar and playbook-runtime commands still have native UI validation callers.
  Songya MCP/query/web binaries retain their separate integration roles. The
  documented audio transcription CLI remains an operator utility.
- Editable JavaScript runs in the native JavaScript runtime. Physical process,
  external MCP and model/provider HTTP protocols remain where currently used.

## Current behavior coverage

The workstation coverage map reconciles all **268** removed TS test/E2E suites
with current native or retained browser checks. It has no duplicate entries,
unmapped deletions or missing check paths. Assertions solely about retired
transport mechanics are removed with those transports.

Native coverage preserves profile/authorization guards, canonical metadata and
read receipts, exact Unicode/byte paging, accepted result/checkpoint identities,
selected model/MCP context, queue/resource ownership, cancellation, process loss,
publication repair and unavailable-source recovery. New public HTTP checks cover
session preferences/listening/list limits, calendar DST and normalization, todo
paging, upload metadata/profile/filename boundaries and real AVIF conversion.

Controlled provider/process checks cover model fallbacks, original missing-ID
tool calls, raw external outcomes, native JavaScript modules/helpers, media
pipelines, memory capture and retained execution. Tests use disposable data;
they do not run live inference, send notifications or operate devices.

The native production/fixture build and TypeScript check pass. The retained
unit gate passes **313 checks in 46 files**. The browser gate passes **84 checks**,
with the existing optional Android case inactive. Go race/vet/filesystem
validation spans full and affected runs. The final domains race run passes all
729 top-level tests (1,278 including subtests) in 507.308 seconds; the complete
conversations race suite and affected vet checks pass after the resource-admission
correction. The rebuilt browser fixture also passes its real file-tool chat and
reconnect check. Two existing test races
were repaired without removing assertions or enlarging deadlines: concurrent
delivery observation before detach, and terminal startup before output
saturation. Temporary timeout diagnostics were removed after isolating the
cache bug. The predecessor, isolation, holistic and simplification reviews are
clear on the same source candidate. Runtime release remains pending.

## Remaining release work

Run the normal commit hooks and integrate current main while preserving
unrelated work. Any implementation/integration change requires the warranted
checks and another complete clean review round before release. Push the exact
committed revision and coordinate the release slot.

Preserve original opaque observations, accepted results, pending publication,
settings, customized workflows, service overrides and independent services.
Historical unresolved outcomes remain unresolved without replay or invented ACKs.
Let useful work settle through the existing native drain. Build and activate the
exact committed revision, perform one brief combined revision/artifact, health,
read-only capability and served-asset verification, and stop probing.

Mark M7.3 complete only after release proof and cleanup of this task's clean,
merged worktree/branch. M7.4–M7.8 retain their separate scope.
