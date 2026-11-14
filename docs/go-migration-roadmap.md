# Full application migration to Go

Clara's application migration from TypeScript/Node to Go is complete. The final
reviewed runtime release is `0fe4c7b2a8e72d20597a54d1a240089bfeb975ef`, deployed
and verified on 2026-11-14. Go owns the application; browser JavaScript, editable
native JavaScript workflows, build/test tooling and independent products retain
their actual roles. See the [current inventory](go-migration-inventory.md).

The ordered checklist and dated handoffs below preserve the migration evidence.
They are not instructions to restore retired hosts or temporary adapters.

Original planning baseline: `9fbe5b4fbb1c532625e6e1b7642c0377db728e08`.
The M0.1 baseline below distinguishes the application runtime from remaining work.
Refresh these facts and ownership before starting another milestone.
The [architecture guide](architecture.md), [API inventory](api-routes.md),
[tool catalog](tool-catalog.md), and package READMEs identify the current owners.

## Destination and priorities

One Go Core application owns HTTP, live connections, application lifecycle,
chat/agents, tool execution, playbooks, and background services. It reuses the
existing Go domain packages. Go serves the UI and its browser assets. Clara's
production application no longer needs Node or TypeScript execution.

Browser JavaScript remains necessary for browser interaction. Follow the agreed
[HTML, Alpine and Web Components direction](ui-direction.md); this plan does not
require a Go/WASM frontend. Remove the old React application and retained
application TypeScript after their replacements work. Editable JavaScript
playbooks remain a product capability, so their actual execution must also work
without the Node application host.

External services, Android platform code, third-party MCP servers and model
backends keep their own languages. Their Clara clients and application wiring
belong in this migration; rewriting those independent products does not.

The priority is to complete substantial application capabilities and retire their
TS execution paths. Moving another small calculation into a subprocess while
leaving its application orchestration in TS is not the main unit of progress.
Prefer direct calls into existing Go packages. Keep a separate worker only where
its actual isolation or external protocol is useful. Do not build a generic RPC
platform, new durable ledger, migration database, or speculative framework.

## Working rules for coexistence

1. **One mutation owner for each store.** Importing the same Go package into two
   processes does not make concurrent writers safe. Trace tools, timers and reads
   that initialize or recover storage, as well as HTTP writes.
2. **One execution owner for each queue and resource.** There must never be two
   chat dispatchers, playbook claimers, notification senders, microphone owners,
   or independent host-wide resource lease managers running the same work.
3. **Route explicitly.** Initially the Go host can forward declared legacy routes
   and streams to an internal-only Node Core. Preserve public URLs, cookies and
   profile context. A Go failure must never trigger a fallback TS write or action.
   Keep the temporary routing list in source; no new routing control plane.
4. **Move all callers with the owner.** Remaining TS callers use the single owner's
   existing API or the smallest necessary temporary data-only adapter. Do not open
   a second store to bypass the transition. Remove the adapter with its last caller.
5. **Preserve recovery across the boundary.** Carry native directory identities,
   known-file observations, auth/profile guards, pending operations and accepted
   results. Missing or unreadable storage must not become empty/bootstrap state.
   Retrying local publication must not repeat an accepted external action.
6. **Keep live execution alive.** A replaceable calculation worker must not forget
   a running effect, returned result, cancellation handle or held resource. Those
   belong to the long-lived execution host until that host is handed over.
7. **Keep canonical formats.** Reuse existing records, receipts and recovery. Do not
   add parallel journals or convert data as a side effect of changing the host.
   Isolate damaged records so healthy profiles and unrelated work continue.
8. **Cut over at a safe boundary.** Stop new admissions, let active effects settle,
   reconcile durable results, stop the old supervisor, then activate the new owner.
   Do not kill useful work to meet a deployment window. Rollback also stops the
   current owner before enabling the previous revision; it is not request fallback.
9. **Compare safely.** Run predecessor comparisons with disposable data and
   controlled providers. Never shadow-execute real tools, sends, deletions or
   generation jobs in both implementations.

These rules implement the project-wide
[durability and recovery requirements](../.cursor/rules/durability.mdc).

## Completed implementation

All application cutovers and the final M7.8 release are integrated and verified. Go Core and
its retained executor own the application; the React workspace, Node application
host and TypeScript domain/worker facades are removed. Browser JavaScript,
editable JavaScript workflows, build/test tooling and independent services retain
their actual roles. The [current inventory](go-migration-inventory.md) lists them.
M7.7 documentation and M7.8 final release closure are complete. See the evidence
log and completed items below.

The following M0.1 section and completed milestone narratives retain their named
historical observations. References there to Node hosts, temporary adapters,
coexistence routes or future handoffs describe those releases, not the current
architecture or instructions to restore retired paths.

### M0.1 baseline

Application baseline: `8ae1ebbd`, including physical conversation deletion and
native push delivery. Refresh the running revision and ownership before starting
another milestone.

Current runtime boundaries remain: `src/server/runtime.ts` hosts Hono and starts
TS services from `src/server/startup.ts`; `app-websockets.ts` attaches the three
authenticated WebSocket hosts. Existing Go owners retain their stores and decisions;
Core still owns application callbacks, leases and subscriptions. JavaScript
playbooks still execute through Node `vm`. Push provider execution is now native,
while Core retains HTTP/cookies, activity and the retained-state supervisor.
The UI branch still proxies `/api/` to Core and imports old browser helpers.

Concurrent scopes confirmed directly with owners and inspected on 2026-11-05:

| Lane                       | State at inspection                                                                                                                                                                                  | Handoff consequence                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation hard deletion | Image pipeline owner; `7eba9a37` committed/pushed/deployed; API active/archive deletion and late-callback checks passed. Authorized purge removed 13 deleted files and preserved 237 others.         | Terminal; use physical deletion with in-memory retry guards, not retired persisted tombstones.                                                        |
| Native push delivery       | GO migrations - 2; `8ae1ebbd` committed/pushed/deployed. Combined gate: 4,270 unit and 263 browser tests plus native/types/lint/docs/build. Native FCM validation-only accepted; no alert delivered. | Terminal verification/cleanup complete. Preserve the native provider, storage/auth observations and accepted outcomes when rehosting Core.            |
| Native UI                  | UI refactor; `clara-ui`, `feat/ui-refactor`, HEAD `e74b2527`; seven local/unpushed menu commits through Media, Memory next.                                                                          | Separate lane, no main/index/production claim. Preserve ports 3000/3001. Branch-complete does not mean integrated or deployed.                        |
| Memory UI                  | Standalone Songya UI `564bdb97`; production checkout/binary revision verified, service active on port 8664. Current record editing is independent.                                                   | No Clara code/release/M0/M1 claim. Does not complete Clara's Memory page or its integration.                                                          |
| Media follow-up            | Image pipeline owner has new adapter-details, bulk-delete and per-style image work; source edits uncommitted, staging/release/GPU batch held for M0.1 handoff.                                       | Coordinate changed Media actions with UI owner before its future parity/integration sign-off. Preserve these edits; they are not M0.1 implementation. |

**Release order:** completed deletion/purge → completed push verification → this
scoped documentation release → the new media task's coordinated release. The
main/index/production slot is transferred explicitly between these owners.
An old table entry is not a lock: reconfirm ownership before each future cutover.

**Next:** M0.2 can inventory the named revision, recording subsequent changes
separately; UI and media preparation can continue in their agreed scopes. M0.4
must use the verified deletion/push contracts, and the UI must reconcile newly
landed Media actions before claiming parity. Complete M0.2–M0.4 before M1.
Do not implement those items as part of this coordination goal.

## Original migration order and tracking

The critical path is **coordination → Go host → domain ownership → complete chat,
agents and tools → complete playbook execution → remaining background/device
services → Node removal**. UI work runs in parallel. Preparation can overlap, but
shared owner cutovers and deployments must be coordinated.

Start with **M0 and M1**, then take M2 as coherent owner handoffs. M3 is the next
large application milestone. Prepare M4's JavaScript compatibility work early:
it is a real dependency of a Node-free release. M5 services can move earlier when
their dependencies and single-owner boundaries are ready.

Check an item only when its stated scope is integrated and verified. Record its
commit, predecessor/review evidence and release proof beside the item or in the
milestone log below. A prototype, Go package build, or branch-only UI page is not
completion. Use the current repository workflow in `AGENTS.md`; do not create
worktrees unless the implementation task explicitly calls for one.

### M0 — Establish ownership and the release baseline

- [x] **M0.1** Refresh main, running revision, active sessions and their scopes.
      Integrate or explicitly sequence push-delivery and hard-delete work before
      capturing contracts they change. Preserve other sessions' edits and artifacts.
- [x] **M0.2** Inventory every remaining TS/TSX application file, Node `.mjs`
      script, worker bridge, browser entry and startup command. Map each to M1–M7
      below, including dynamically loaded helpers and configured legacy features.
      Record deliberate browser/build-only exceptions with a reason.
      [Source inventory](go-migration-inventory.md): baseline `6c51c7c8`, 1292 paths,
      execution entries, native owners, exceptions and separately pinned UI/deployed scope.
- [x] **M0.3** For the first owner handoff, list every caller, writer, queue,
      supervisor, live resource and persisted format. Repeat this small mapping for
      each later handoff; keep it with the implementation rather than inventing a
      permanent migration registry.
      [First Go host handoff](go-host-handoff.md): source baseline `6c51c7c8`,
      reconciled with the integrated M0.2 inventory. No runtime ownership moved.
- [x] **M0.4** Capture baseline behavior and predecessor fixtures for auth/profile
      isolation, chat/tool continuation, privacy, queue recovery, deletion, playbooks,
      notifications and browser reconnect. Use controlled external capabilities.
      [Behavior baseline](development.md#test-isolation): source `467a7e28`, reusable
      coverage for all eight areas and an assembled-app HTTP auth/profile capture.

Exit: the next milestone has an agreed owner and a testable boundary, without
overlapping another session's work. The running release is still usable.

### M1 — Introduce the Go application host

Completed **M1.1–M1.5** in release
`905892a9745b645dc996e7b23b318bf9672820c2`.
M0.4 was integrated before runtime implementation.

The final parity, isolation, holistic and simplification review round found no
further issues on the unchanged candidate. The normal commit hook passed 4,045
unit tests (3 existing skips), 261 browser tests (4 existing skips), all native
race/vet checks, types, lint, documentation and production build checks.
Controlled Go-fronted fixtures prove chat/tool completion, uploads, all three
live transports, reconnect, accepted-write reply loss and job/lease survival
across Go failure. Disposable service/launcher checks cover independent/full
restart, shutdown and rollback; see [handoff evidence](go-host-handoff.md#m1-qualification-evidence).

- [x] **M1.1** Add the Go Core entry point, configuration, startup/shutdown,
      readiness, service lifecycle and graceful admission/drain behavior. Reuse native
      configuration/auth owners. Compose the native UI server with this application
      direction instead of creating a permanent extra gateway product.
- [x] **M1.2** Serve the stable public interface from Go. Forward only explicitly
      listed legacy HTTP paths to internal Node; preserve methods, status/errors,
      cookies, headers, upload limits, streaming and disconnect cancellation. Preserve
      service-token, origin and authenticated profile semantics. Prevent direct public
      access to the internal legacy listener.
- [x] **M1.3** Carry `/api/live/ws`, `/api/terminal/ws`, `/api/desktop/ws` and
      streaming HTTP through the transition with upgrade/auth, replay, acknowledgements,
      heartbeat, backpressure and reconnect behavior intact. Initially forwarding a
      stream does not make its subscriptions or producer Go-owned.
- [x] **M1.4** Add development/build/service support for the mixed release. The Go
      host must supervise or connect to legacy Core without launching duplicate
      background work, native writers or execution hosts. Keep current Core as the
      execution owner until the appropriate later milestone.
- [x] **M1.5** Release the front door and verify authenticated browsing, a complete
      chat/tool result, reconnect, uploads and the affected live transports. Prove a
      failed native request cannot dispatch a second legacy action.

Exit: Clara runs behind the Go host with explicit legacy routes. This is
infrastructure progress, not a completed application migration.

### M2 — Rehost native-backed domains and their application APIs

Transfer coherent domain groups, one owner at a time. Remaining TS code must use
that owner; it cannot retain an independently initialized native writer.

Completed **M2.1** in runtime release
`686fe45881d31b9be7869eacb825ed60c8e18f8c` is merged, pushed, built and deployed.
Go owns authentication/profiles; Node retains the existing execution and other
native domain owners. Both use private mode-0600 Unix sockets.

The unchanged candidate passed parity, isolation, holistic and simplification
reviews, plus the normal gate: 4,033 unit tests (3 existing skips), 262 browser
tests (4 existing skips), all native race/vet checks, types, lint, docs and build.
Fixture lifetime follow-up `527607ab` passed the same full gate and left no
auth fixture process running. Predecessor HTTP/body/path/Origin captures,
mobile recovery/expiry, identity repair and job/lease survival are covered.

Completed **M2.2** in runtime release
`27e39571ec2d7c8ce02cfa1e8cc45ab1d0853eae`.

The unchanged candidate passed all four source reviews and the normal gate:
3,996 unit tests, 263 browser tests, native race/vet, types, lint, docs and build.
See the [domain handoff](go-host-handoff.md#m22-domain-owner-qualification).

- [x] **M2.1** Move authentication and profile lifecycle: users, pairing, service
      auth, sessions/cookies, logout/revocation, selected-profile guards and trusted
      request context. Preserve opaque security/profile observations after reconnect.
- [x] **M2.2** Move settings, identity, instructions, agents and skills editing,
      workspace files, scratchpad and presence APIs/tools. Reuse native owners and
      storage; preserve permissions, path expansion, user overrides and repair.


Go Core owns the shared agenda stores, application APIs and event/todo/cooking
policy. Node retains provider/physical execution, timers and schemas until M3/M5.
See the [agenda handoff](go-host-handoff.md#m23-agenda-and-cooking-owner-qualification).

- [x] **M2.3** Move events, todos, agenda, calendar entry APIs and Epicure/cooking
      application adapters. Keep calendar provider synchronization single-owned until
      its M5 handoff. Do not duplicate recurrence or date policy in handlers.
- [x] **M2.4** Move native-backed conversation/session/message/read-state APIs
      with history, privacy, search, naming and mutation side effects. Coordinate
      live aborts, queued input and cache invalidation with the still-active execution
      host. Use the new hard-delete semantics and prevent late callback resurrection.
      [Conversation handoff](go-host-handoff.md#m24-conversation-owner-qualification).

Go Core composes one media mutation owner and telemetry sampler; remaining Node
callers use that owner. Generation/playbooks, physical execution, leases, speech,
preset editing/playback and backend cleanup remain at their later handoffs.
See the [media handoff](go-host-handoff.md#m25-media-and-diagnostics-ownership).

- [x] **M2.5** Move media/file/asset APIs and telemetry/diagnostic reads whose
      dependencies are ready. Retain authenticated references, cleanup guards and
      visibility rules. Schedule effectful generation and live activity with M3–M5.
- [x] **M2.6** Rehost notification HTTP registration/status/logout integration
      around the push session's native owner. Transfer the sender/supervisor exactly
      once. Retain confirmed provider outcomes through local settlement failures;
      preserve the existing retry identity for ambiguous outcomes without promising
      exactly-once delivery from the provider.
      Native HTTP/logout and supervision share the conversation/auth owners;
      replaced TS push routes, facades and polling are removed.
      [Notification handoff](go-host-handoff.md#m26-notification-application-ownership).

Exit per group: its HTTP and tool callers use one Go owner, its TS policy/writer
path is removed, and restarting either side cannot bootstrap over known storage.

### M3 — Move complete chat, agents, tools and live execution

This is a substantial vertical slice. Current anchors include
`packages/llm-response`, `src/lib/server/chat/execution.ts`, `llm/tool-loop.ts`,
`tools/jobs/service.ts` and `chat/state-engine.ts`. Port the application host
around the existing conversations, context, response, MCP and process packages.

- [x] **M3.1** Move model/provider request construction and streaming chat/agent
      loops: routing, selected MCP bindings, tool selection, permissions, budgets,
      steering, cancellation, context-size recovery and missing-answer recovery.
      Keep accepted effects and model-facing result identities through retries.
      Context/materialization, physical callbacks/leases and live persistence/publication
      retain their current owners until the later M3 handoffs.
- [x] **M3.2** Move context assembly, editable templates, recollections, working
      memory and media materialization. Reuse native projection and response parsing;
      preserve Unicode/word-boundary behavior currently supplied by `Intl.Segmenter`.
      [Context handoff](go-host-handoff.md#m32-context-ownership-and-qualification).
- [x] **M3.3** Move the actual tool registry, schemas and callback implementations,
      argument/path preparation and result shaping. Reuse domain packages instead of
      retaining duplicate file access or policy. Trace built-in, contextual and
      dynamically discovered MCP tools against the current tool catalog.
      [Tool handoff](go-tool-registry-handoff.md) records the boundary and finite
      physical adapters remaining for later milestones.
- [x] **M3.4** Move the execution host: physical callback dispatch, live job
      registrations, promises/continuations, host-wide resource leases, timers,
      abort/cancel handling, shutdown and result publication. Reuse native admission,
      receipts, ledger, dependency and lifecycle decisions. Transfer dispatch only
      after all callers can use the same Go execution owner.
      [Execution handoff](go-host-handoff.md#m34-execution-owner-qualification)
      records the native owner, retained physical adapters and release evidence.
- [x] **M3.5** Move run state, live activity, event batching, steering queues,
      subscribers, transcript delivery and live transport producers. Preserve user
      and private-run isolation, ordering, acknowledgements and exact-run cancellation.
      [Live ownership handoff](go-live-runs-handoff.md).
- [x] **M3.6** Move saved tool-result retrieval, attachments, checkpoint recovery,
      failed-run resume and delivery acknowledgements. Reuse accepted job results;
      test lost replies, delayed publication, host/worker restart and unavailable
      records without redispatching accepted actions.
      [Result recovery handoff](go-result-recovery-handoff.md).
- [x] **M3.7** Move chat queue admission/dispatch, title requests, compaction and
      recall model invocation, background scheduling and publication. Keep newer
      queued input runnable across history edits and retain source-bound guards.
      Runtime release `1d8e46eb` is merged, pushed, built and deployed with M3.8.
- [x] **M3.8** Cut over normal chat, generic agents and tool jobs together at a
      drained boundary. Exercise foreground chat, delegated work, queued sends,
      edit/delete during a run, reconnect, cancellation and recovery in the release.

All four source reviews were clear on the unchanged integrated tree `f5d739fc`.
Normal Node 24 hooks passed 3,621 unit tests (2 existing skips), 164 browser tests
(1 existing skip), native race/vet/filesystem, types, lint, docs and build.
One brief production check verified exact loaded artifacts, health, served assets,
actual queued chat and retry deduplication, receipt settlement, background title
generation and native recall.
See the [chat ownership and release proof](go-chat-cutover-handoff.md#production-release).

Do not serialize TS function closures into a Go scheduler. The Go execution host
owns tool dispatch, resource leases, live run state and model invocation in the
deployed M3.7/M3.8 release. Node retains the documented M4/M5 capabilities.
Any temporary Go/legacy
invocation boundary uses data, stable invocation IDs and outcomes.
For nested Go jobs → legacy playbooks → Go child jobs, preserve parent linkage,
coordinator exemptions, cancellation and result receipts; test for deadlock and
duplicate effects. Retire that boundary when M4 completes.

Exit: an ordinary conversation and its tools/agents execute entirely in Go. Node
is no longer the chat execution or resource-admission authority.

### M4 — Complete playbook execution, including JavaScript

M4.1 and M4.2 are integrated in runtime revision `87f2f2dd`. Go owns registered
playbook execution, callbacks and root/module JavaScript evaluation. The existing
Node queue supervisor and physical/data adapters retain their later boundaries;
this does not complete M4 as a whole.

All four reviews, including an independent repeat round, were clear on integrated
tree `4d53dd1603bc0c7ca6a4dcf8c65ee1f323868ec6`. Normal Node 24 hooks passed
3,529 application tests and 166 browser tests, native race/vet/filesystem, types,
and build. Two existing application tests and one browser test remain skipped.

- [x] **M4.1** Move model, shell, tool, nested-playbook and media callbacks,
      execution actions, run streams and cancellation into Go. Existing
      run/step/output/checkpoint formats, admission, permissions and accepted
      results are preserved in the shared M4.1/M4.2 release.
      [Execution ownership and release proof](go-playbook-execution-handoff.md).
- [x] **M4.2** Inventory and implement the JavaScript behavior actually used by
      bundled and customized deployed workflows, including async helpers, module
      loading, filesystem access and the exposed application helpers. Root scripts
      and recursive JavaScript helpers execute through the Go-hosted runtime;
      the Node evaluator and its unused execution graph are removed after porting
      meaningful predecessor coverage.
      [JavaScript inventory, ownership and release proof](go-javascript-handoff.md).
- [x] **M4.3** Replace Node dependencies in bundled `.mjs` helpers for
      `generate-clara-image`, `generate-clara-video`, `generation-references`,
      `identity-seeds`. Preserve user-customized copied recipes
      and helper settings; coordinate with their owner before updating live copies.
      Runtime release `c3e92133`
      is merged, pushed, built, deployed and verified; predecessor `90238150`.
      Four clean reviews on unchanged tree `94a8f0f9`; normal hooks passed
      3,529 application and 166 browser tests, native race/vet/filesystem, types,
      lint, docs and build. One controlled native-helper workflow verified all four
      families, exact loaded artifacts, health, console/results and served assets.
      [Helper ownership, qualification and release proof](go-playbook-helpers-handoff.md).
- [x] **M4.4** Move image/video recipe/provider orchestration, generation and
      regeneration, output/asset publication and retained-reference cleanup. Keep
      provider effects and local publication separate so repair does not regenerate
      an already accepted output. Reuse native media and process owners.
      Complete: runtime `eb0b41e1` is merged, built, deployed and verified;
      predecessor `67874fb5`. Four clean reviews and normal application, browser,
      native, type, lint, documentation and build checks passed. Controlled native
      generation and public regeneration preserved frozen scripts, seed and bytes
      without provider generation calls. Customized workflows and memory source
      records were preserved. Task cleanup is complete.
      [Generation ownership and release proof](go-generation-handoff.md).
- [x] **M4.5** Transfer the playbook supervisor/queue once, then exercise manual,
      queued, nested, model/tool, image/video and interrupted runs. Prove restart and
      cancellation preserve useful outputs and do not repeat confirmed effects.
      Complete: runtime `5a13d838` is merged, built, deployed and verified;
      predecessor `7060c695`. Native, application, browser, type, lint,
      documentation and build checks passed. Controlled process-loss qualification
      and public manual/queued execution verified native ownership and recovery.
      Customized workflows and memory source records were preserved. Task cleanup
      is complete. [Supervisor ownership and release proof](go-playbook-supervisor-handoff.md).

Exit: supported editable playbooks execute without Node, including their real
helpers and generation paths. Remove the temporary legacy execution adapter.

### M5 — Move the remaining services and device integrations

Prepare independent items in parallel with M3/M4 if owners are coordinated. Move
timers only after their effect endpoints and state owners are ready.

- [x] **M5.1** Move automations' callback/event bridge, runtime supervisor and user
      scheduling. Move calendar provider/MCP synchronization and its recovery loop.
      Reuse native rule, event and calendar decisions; transfer each dispatcher once.
      Complete: runtime `06e73ee9` was built and verified; predecessor `73ba2c47`.
      Four final reviews and normal Go/type/lint/docs/build gates, 3,258 unit and
      166 browser tests passed. Controlled process-loss tests preserve accepted
      model/calendar identities. Native automation, memory recall and helper
      admission recovery were verified. Task cleanup is complete.
      See [ownership, qualification and live proof](go-automation-runtime-handoff.md).
- [x] **M5.2** Move autonomy and follow-up timers, live-busy observations and chat
      launch, then inner-voice model/chat execution. Preserve privacy, source-bound
      contributions, fairness, cancellation and resumed work.
      Completed 2026-11-10: runtime `61f233fd` pushed, built and verified on
      `clara.local`; four reviews clear on integrated tree `fa85e211`.
      Native race/vet, 2,865 application and 166 browser checks passed; latest
      recall integration and real Node-unavailable Core-loss checks passed.
      First cutover preserved existing guards and accepted work.
      See [ownership, checks and release proof](go-thinking-runtime-handoff.md).
- [x] **M5.3** Move SOUL daily/reaction/MAGI orchestration, model requests and
      publication. Retain current user timezone, permitted maintenance windows and
      idle requirements; test scheduling outside the allowed window and after restart.
      Completed 2026-11-11: runtime `8e82db7c` pushed, built and verified on
      `clara.local`; TS reference `3ff98464`, integrated after `c1d7c826`.
      Four reviews clear on integrated tree `c7e33f50`; native race/vet,
      2,829 application tests, browser recovery and integrated context checks passed.
      Native Node-unavailable process-loss coverage preserves accepted model work.
      One read-only revision/health/admission/SOUL-metadata/asset proof passed;
      original calendar and filesystem guards retained, no accepted work interrupted.
      See [ownership, checks and release proof](go-soul-runtime-handoff.md).
- [x] **M5.4** Move Songya clients and automatic recall/context integration.
      Completed 2026-11-11: runtime `02b05eaf` pushed, built and verified on
      `clara.local`; TS reference `db6c045f`. Four reviews clear on integrated
      tree `817e19cc`; native race/vet, 2,809 application and 166 browser checks
      passed across full and affected correction runs. Native Node-unavailable
      Core-loss and accepted-write cleanup recovery checks passed.
      One read-only artifact/health/admission/memory/context/asset proof passed;
      original opaque/auth/calendar guards retained before Core startup.
      See [ownership, checks and release proof](go-songya-integration-handoff.md).
      Songya owns query and record embeddings. The legacy memory engine is retired
      by the user's explicit product decision; its tools, workers, settings and
      build dependency have been removed. Preserve stored memory data and accepted
      historical work. Do not recreate the retired engine or its maintenance scheduler.
- [x] **M5.5** Move speech parameters/modes, batches, partial clips, references,
      WAV/base64 handling and playback coordination. Remove unnecessary Go → Node
      PCM → Go round trips. Move voice focus, listener lifecycle, recording,
      transcription delivery, authenticated audio routes and voice-command submission.
      Complete 2026-11-11: runtime `fbaa3a8c` is integrated,
      pushed, built, deployed and verified; TS reference `004db8c1`.
      Four reviews clear on integrated tree `ae1cd280`; native race/vet/filesystem,
      2,689 application and 166 browser checks passed across full/affected runs,
      with normal type/lint/docs/build hooks and Node-absent Core-loss recovery.
      One read-only artifact/health/admission/audio/device/listener/asset proof
      passed. Original opaque/auth/calendar observations, Songya and overrides
      were preserved.
      [Ownership, checks and release proof](go-speech-voice-handoff.md).
- [x] **M5.6** Move sounds/breathing/lighting application choices, settings,
      lifecycle and shutdown coordination around existing native implementations.
      Preserve one owner of physical playback, capture and hardware resources.
      Complete 2026-11-12: runtime `f0f02147` is integrated,
      pushed, built, deployed and verified; TS reference `38657597`.
      Four reviews clear on integrated tree `5b6a379d`; native race/vet/filesystem,
      2,612 application and 166 browser checks passed across full/affected runs,
      with normal type/lint/docs/build hooks and Node-absent Core-loss recovery.
      One read-only artifact/health/admission/sounds/breathing/lighting/asset proof
      passed. Original opaque/auth/calendar/sound observations and settled work
      were preserved, together with independent services and service overrides.
      [Ownership, checks and release proof](go-sounds-breathing-handoff.md).
- [x] **M5.7** Move physical-phone display configuration/client auth, attention,
      gallery/generated media and speech forwarding. Move mobile proxy/tunnel
      headers, origin checks and revocation integration around existing auth owners.
      Complete 2026-11-12: runtime `d1b45643f` is integrated,
      pushed, built, deployed and verified; TS reference `f43c2b97`.
      Four reviews clear on unchanged integrated tree `c9de5e04`; native
      race/vet/filesystem, 2,589 application and 166 browser checks passed across
      full/affected runs, with normal type/lint/docs/build hooks and Node-absent
      Core-loss recovery. One read-only artifact/health/admission/display/gallery/
      mobile/listener/asset proof passed. Original guards and settled work were
      preserved, together with independent services.
      [Ownership, checks and release proof](go-phone-mobile-handoff.md).
- [x] **M5.8** Move terminal streaming and desktop RDP/Guacamole TCP/WebSocket
      handshakes. Preserve capability/auth/profile checks, resize, disconnect cleanup
      and reconnect. A working reverse proxy alone does not complete these hosts.
      Runtime release `df1475283770b44bd215ee9cce4a3d4c756156b6` is merged, pushed, built,
      deployed and verified. Four clean reviews on the unchanged integrated tree;
      native race/vet, current application/browser checks and normal build hooks
      passed. Node-absent terminal owner-loss and desktop handshake checks passed.
      Original observations and accepted receipts were preserved.
      [Ownership, checks and release proof](go-terminal-desktop-handoff.md).
- [x] **M5.9** Move remaining activity, heartbeat, metrics, diagnostics, run-view
      projection, weather and URL-summarizer clients, plus any residual file,
      instruction, todo, event or cooking adapters. Keep the independent Rust URL
      summarizer and other external services outside the language rewrite scope.
      Completed 2026-11-12: runtime release
      `e5a0ccbbd18f8e8729d6232d1e2b062c225666ae` is merged, pushed, built,
      deployed and verified; TS reference `df5f5746302cf02ff3d52fef33b58a3aa7b229db`.
      Four reviews clear on unchanged integrated tree `5343a0e3`; native
      race/vet/filesystem, 2,550 application and 166 active browser/API checks
      passed across full/affected runs, with normal type/lint/docs/build hooks
      and Node-absent Core-loss recovery. One read-only artifact/health/admission/
      heartbeat/metrics/tools/diagnostics/asset proof passed. Original observations,
      accepted receipts, settings/workflows and independent services were preserved.
      [Ownership, checks and release proof](go-remaining-domains-handoff.md).
- [x] **M5.10** Remove the remaining application timers, reconnect
      loops and Node native-worker supervisors. Preserve directory/security/profile
      guards and provider outcomes identified by the push-delivery work.
      Completed 2026-11-12: runtime release
      `e923c7d4eda48b785a30db434f9dd2ccefa534ea` is merged, pushed, built,
      deployed and verified. Four reviews clear on unchanged tree `8374e117`;
      TS reference `0a099f6d721d214ab79f74bc0721b487dc9f610d`.
      Native race/vet/filesystem, current application and browser checks passed
      across full/affected runs, with normal type/lint/docs/build hooks and a
      Node-absent production-launcher drain. Core and the retained executor now
      own all M5 lifecycle work; the Node host, final routes/proxy and unit are
      removed. One artifact/health/admission/native queue/authorization/asset proof
      passed. Original observations, accepted receipts, configuration and
      independent services were preserved. [Ownership and release evidence](go-lifecycle-handoff.md).

Exit: all recurring and device work is Go-hosted. Node no longer owns a timer,
provider callback, hardware resource, native-worker supervisor or application stream.

### M6 — Finish the native UI and browser boundary, in parallel

The native page migration and React retirement are integrated on main at
`97d008e8`. [The migration record](../apps/clara-ui/MIGRATION.md) contains the
page parity and recovery checks. The Go public application now serves native
pages and assets. The remaining application TypeScript and backend ownership
handoffs below are separate work; UI integration does not complete them.

- [x] **M6.1** Review and integrate completed branch pages, including expected-user
      save guards, private-run filtering and cancellation behavior. Preserve mobile
      chat usability and the agreed compact control surface.
- [x] **M6.2** Complete Memory's Songya handoff and recall settings, Skills, nested
      Settings editors, Connect, Diagnostics, More and the global terminal.
- [x] **M6.3** Remove old-tree imports. Browser helpers and their tests now live in
      `apps/clara-ui/src`; editor, desktop and notification entries retain only
      their actual native browser dependencies. The prototype Node Core is retired.
- [x] **M6.4** Retire remaining application TS/TSX and duplicated shared policy in
      `packages/clara-shared`. Keep Go authoritative for permissions and persisted
      contracts. Use minimal browser JavaScript for interaction and, where needed,
      generated contracts rather than maintaining a second domain implementation.
      Runtime release `4bf156d52531ac0617737fa4b8e0eec38f29d567` is merged,
      pushed, deployed and verified. All four reviews clear on unchanged integrated
      tree `c5fcff20`; TS reference `195596f93056616a4a953775ac94ea204af0da18`.
      Application TS/TSX and the shared workspace are retired; Go owns domain
      normalization, permissions/exposure, model rules and canonical publication.
      Local native/browser checks and normal commit gates passed. One brief
      artifact/health/native-capability/served-asset proof passed. Original
      observations, accepted receipts, configuration and independent services were preserved.
      [Ownership, review and release evidence](go-browser-policy-handoff.md).
- [x] **M6.5** Connect every page and browser worker to Go-owned APIs/live streams.
      Preserve browser notifications, Android wrapper behavior, uploads, media,
      editing, accessibility and reconnect. Account explicitly for retained browser
      libraries such as the editor and Guacamole client.
      Completed 2026-11-13: runtime release
      `58623c02be29ad2ebd0a9ed65a8660fca93379a0` is merged, pushed, deployed
      and verified. Four reviews clear on unchanged integrated tree `c4d4bd86`;
      TS reference `195596f93056616a4a953775ac94ea204af0da18`.
      Native race/vet/filesystem, 2,473 unit checks, full/affected browser checks,
      real native page/save boundaries and disposable Android acceptance passed.
      Normal hooks and signed Android packaging passed. One brief runtime,
      health/native-capability/served-asset verification passed. Original
      observations, accepted receipts, configuration and independent services were preserved. [Boundary, checks and release proof](go-ui-integration-handoff.md).
- [x] **M6.6** Remove the React application, its entry points and the separate
      native UI prototype proxy. The Go application serves pages/assets and
      redirects old conversation links. Normal Go and browser gates verify these
      routes; verify the deployed revision and served assets during release.

Exit: the complete shipped interface uses the Go application. No retained TS
application helper or old React import is hidden behind the native pages.

### M7 — Remove Node and prove the whole application

Depends on M1–M6. Do not call this done while a required script or background
feature still starts Node.

- [x] **M7.1** Close every current API inventory group: activity, agents, assets,
      audio, auth, automations, calendar, chat, chat-embeddings, desktop, diagnostics,
      display, events, files, health, identity, media, media-generations, memory,
      messages, mobile, playbook-queue, playbooks, push, runs, sessions, settings,
      skills, subconscious, system, todos, tools and users. Refresh the inventory and
      include additions. Remove the final legacy route and listener.
      Completed 2026-11-13: runtime release
      `07389569a3109fe2522bc2f3921cb1d438895b44` is merged, pushed, deployed
      and verified. All 35 current groups map to native owners/callers/checks;
      generated inventory includes 125 paths and 183 method/path pairs with all
      three WebSocket upgrades. Encoded folder-playbook routing is repaired;
      obsolete forwarding context is removed. Four reviews clear on unchanged
      integrated tree `fc119ef9`; full Go filesystem/race/vet and 2,473 unit
      checks passed. Browser validation passed across the full and affected
      runs; one unreproduced scroll-anchor failure is retained in the evidence.
      Normal hooks and one runtime/health/native file-read/served-asset proof
      passed. Original observations, accepted receipts, configuration and
      independent services were preserved.
      [Ownership, reviews, checks and release proof](go-api-closure-handoff.md).
- [x] **M7.2** Replace operational Node scripts: SOUL update/reactions, chat-memory
      review, Songya/calendar configuration, configured-user discovery and development
      startup. Audit all startup hooks and dynamically invoked commands, not just
      package dependencies. Retain build/test-only Node use only if explicitly recorded.
      Completed 2026-11-13: runtime release
      `e2f49f23d89880b9ad36042b4517d1a140925ac8` is merged, pushed, deployed
      and verified. Development supervision uses the existing Go launcher;
      obsolete Node startup and unused profile discovery are removed. Existing
      native SOUL/configuration ownership remains authoritative; retired chat-memory
      review is not restored. Remaining Node tooling roles are explicit.
      Four reviews clear on unchanged integrated tree `836f6974`; native
      filesystem/race/vet, 2,473 unit and 168 browser checks plus normal hooks passed.
      One exact artifact/health/read-only SOUL/admission/served-asset proof passed.
      Original observations, accepted receipts, configuration and independent
      services were preserved.
      [Ownership, reviews, validation and release proof](go-operations-handoff.md).
- [x] **M7.3** Remove Node FIFO/stdio supervisors and TS `*-engine` adapters,
      obsolete worker scripts, duplicate projections and dead compatibility paths.
      Retain useful native worker protocols only where a real caller still needs them.
      Completed 2026-11-13. Runtime release
      `d25a626bb641a33abfa829e970aefeb1c33b73d1` is integrated, pushed,
      deployed and verified. Four reviews clear on unchanged integrated tree
      `ef1aae26`; predecessor `938f8a3a8`. All 268 retired TS suites map to
      native/retained browser checks. Full and affected native race/vet/filesystem,
      313 unit and 84 browser checks, rebuilt browser tool/reconnect proof and
      normal hooks passed. One exact artifact/health/read-only owner/media and
      seven-entry-asset verification passed. Original observations, accepted outcomes and settings/workflow files
      were preserved. Task worktree/branch and production build/
      operators removed; service overrides, independent services and unrelated
      work preserved. [Ownership, reviews, validation and release proof](go-bridge-retirement-handoff.md).
- [x] **M7.4** Replace production build/start/systemd commands and container runtime
      requirements. Remove obsolete Node production dependencies, backend bundling
      and TS entry points. Keep browser asset tooling only for its actual build role.
      Completed.
      Runtime release `70557ee8ad2ab708999a18a8a923d9f4b2a5aea5` is merged,
      pushed, deployed and verified. Four reviews clear on unchanged integrated
      tree `945b25b1`; implementation baseline `0fd65b860`. One native build/install
      entry replaces duplicate build commands; browser tooling is separate.
      Installed updater/order templates are reconciled without running upgrades.
      Eight focused build/update checks, full native race/vet/filesystem,
      313 unit and 84 browser tests plus normal hooks pass. One exact artifact,
      health, non-mutating capability and seven-entry-asset verification passes.
      Original observations, accepted receipts and settings/workflow files
      are preserved.
      Task worktree/branch, production build/operators and temporary inventory
      are removed; independent services, overrides and unrelated work preserved.
      [Ownership, reviews, validation and release proof](go-production-build-handoff.md).
- [x] **M7.5** Transfer meaningful predecessor/recovery/integration coverage to the
      final implementation before removing TS tests. Exercise startup, auth/profile
      isolation, chat/tools/agents, playbooks, background work, notifications, devices
      and UI reconnect with Node unavailable to the Clara application in a controlled
      deployment environment. Do not disable unrelated external MCP services.
      Completed 2026-11-14. Runtime release
      `b87564fe9137b13156c16e317eaf7dd796856a5a` is merged, pushed,
      deployed and verified. Four reviews clear on unchanged integrated tree
      `875dd837a`; baseline `a9309f203`. Full native filesystem/race/vet,
      314 unit and 84 active browser cases pass across full/affected checks;
      actual Node-unavailable launcher/reconnect/drain acceptance and normal
      hooks pass. Completed playbook admissions no longer block replacement
      drain; final transcript paging preserves reading position. One exact
      binary/health/read-only capability/paging-template/seven-asset proof passes.
      Original observations, accepted receipts and settings/workflow files preserved. Own worktree/branch
      and production build/operators removed; independent services, overrides
      and unrelated work preserved.
      [Ownership, reviews, validation and release proof](go-native-coverage-handoff.md).
- [x] **M7.6** Review restart, damaged/unavailable storage, lost publication,
      cancellation, deletion and rollback behavior across the complete application.
      Confirm there is no second writer, dispatcher or resource-lease authority.
      Completed 2026-11-14. Runtime release
      `ef4dc6b693eecf291879115908068f00b248c606` is merged, pushed,
      deployed and verified. Four reviews clear on unchanged integrated tree
      `c3dfb98ea`; baseline `b5a7e7c17`. The complete ownership/recovery map
      includes the independent image app. Five source/publication/deletion gaps
      are fixed using existing owners; duplicate source validation and obsolete
      image-resolver tests are removed. Native filesystem/race/vet, 291 current
      unit and 84 browser checks pass across full/affected runs, together with
      eight build/update recovery checks and normal hooks. One exact binary,
      health, admission, media-read and seven-asset verification passes.
      Original observations, accepted receipts and settings/workflow files
      preserved; independent services, overrides and user data retained.
      Own worktree/branch and production build/operators removed.
      [Ownership, reviews, validation and release proof](go-recovery-audit-handoff.md).
- [x] **M7.7** Update architecture, development, operations, configuration, API and
      feature docs to the actual Go owners. Remove stale Node instructions and record
      deliberate external/browser/build-tool exceptions.
      Completed 2026-11-14. Documentation release
      `3b9d05c6c19a85b43227ea2ba5b7fa9a91b9a6da` is integrated, pushed,
      deployed and verified. Four reviews clear on unchanged integrated tree
      `22e38aaa2`; baseline `71c81a20b`. Updated 46 guides/READMEs and
      removed 1,025 net lines, including the retired-path census, obsolete fixture
      references and Node/React/phone-sync instructions. Current APIs, native
      JavaScript, browser/build tooling and independent service owners are explicit.
      Documentation generation/checks cover 113 Markdown files, 126 routes and
      111 tools; 587 changed-file link targets, the native documentation-tool race
      check and normal hooks pass. One final proof verified exact artifacts, health,
      admission, seven native documentation reads and seven served browser assets.
      Original observations, accepted receipts, settings/workflow files,
      overrides and independent services were preserved. Own worktree/branch
      and production build/operators removed; unrelated edits preserved.
      [Current inventory and source review](go-migration-inventory.md#m77-documentation-closure).
- [x] **M7.8** Complete the review/release loop below, push and deploy the exact
      final revision, verify revision/health/affected behavior/served assets once, and
      record the evidence. Remove only this task's authorized temporary artifacts.
      Completed 2026-11-14. Final runtime release
      `0fe4c7b2a8e72d20597a54d1a240089bfeb975ef` is integrated, pushed,
      deployed and verified. Four reviews clear on unchanged integrated tree
      `8bd28334b`; baseline `d3dee35be`. Removed an unused Node helper command,
      duplicate path selection and the delayed initial-history scroll override.
      Public APIs, persisted contracts and existing mutation/execution owners stay
      unchanged. Current source review refreshes 83 coverage groups to 315 check
      paths, accounting for the intentional independent image-app cutover.
      Full native filesystem/race/vet and 281 unit checks pass; full/affected browser
      runs cover all 84 cases, with the existing optional Android case inactive.
      The original paging failure is retained; all 29 chat cases and its unchanged
      paging assertion pass after repair. Actual production-launcher acceptance with
      Node/npm and the operator home unavailable passes native tools, one playbook
      effect, Core loss, draft/reconnect, uploads, profile isolation and shutdown
      using controlled providers. Eight build/update checks and normal hooks pass.
      One final proof verified exact artifacts, health, admission, native owner/docs
      reads, the served paging template and seven assets. Runtime probing stopped.
      Original observations, accepted receipts, settings/workflow files,
      overrides and independent services were preserved. No production tests,
      qualification workloads, deployment backups or unrelated upgrades were run.
      Own merged worktree/branch and production build/operators removed; unrelated
      work preserved.
      [Final scope and evidence](go-migration-inventory.md#final-assembled-application-review).

Exit: Clara's full production application works without a Node application
runtime, with all supported features accounted for and no legacy fallback path.

## Required implementation and review loop for every release slice

Each implementation goal must include this sequence. A milestone can have several
releases, but each slice must finish a meaningful ownership boundary.

1. Coordinate scope and capture the actual TS predecessor, all callers and formats.
   Follow current `AGENTS.md` and preserve unrelated concurrent changes.
2. Implement the complete slice, including runtime wiring, recovery and removal
   of the replaced TS path. Choose the smallest clear implementation; delete
   unnecessary code rather than add optional abstractions.
3. Review against the TS predecessor for observable parity. Fix findings and
   repeat until clear. Intentional behavior changes need an explicit decision;
   do not silently tighten accepted inputs or remove working capabilities.
4. Review in isolation for correctness, authorization, concurrency, durability,
   recovery, cancellation and meaningful failure behavior. Fix and repeat.
5. Review holistically with all callers, native owners, queues, UI, background
   work and deployment boundaries. Fix duplication and ownership gaps; repeat.
6. Review simplification and cleanup. Remove redundant policy, temporary bridges,
   dead TS paths, extra state and unused abstractions. Fix and repeat.
7. Repeat all four reviews until a complete round finds no issues on the same
   source. Any intervening implementation/integration change invalidates that
   clean round. Run required checks plus predecessor and recovery proofs relevant
   to the slice; compilation and self-authored happy-path fixtures are insufficient.
8. Commit only the intended changes, integrate with current main, push, and build
   the exact revision. Coordinate the production slot and recheck live work just
   before restart. Wait for useful work to finish. Verify the running revision,
   health and affected capability, including served assets where relevant, then
   stop. Follow [operations](operations.md); do not expand a successful release
   into unrelated investigations.
9. Record evidence and update these TODOs. Clean up only task-owned artifacts
   with the applicable authorization; preserve other sessions' work.

## Milestone evidence log

Keep entries short. Link detailed evidence from the relevant implementation or
release record; this document should remain a usable checklist.

| Milestone / item IDs | Owner / status                                                             | Integrated revision                                        | Clean review round and checks                                                                            | Release / recovery proof                                                                    |
| -------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| M0.1 | Complete: baseline established | Application baseline `8ae1ebbd` | Formatting and documentation checks | Physical deletion and native push delivery contracts captured |
| M0.2                 | Complete: GO migrations - 2; [source inventory](go-migration-inventory.md) | This documentation commit; source baseline `6c51c7c8`      | Clean source/isolation/holistic/simplification cycle; 1292 paths reconciled; docs/format checks          | Documentation only; no application, configuration or canonical data changes                 |
| M0.3                 | Complete: GO migrations - 1; [host handoff](go-host-handoff.md)            | This documentation commit; source baseline `6c51c7c8`      | Clean source/isolation/holistic/simplification cycle; locked docs/format checks                          | Documentation only; one legacy execution owner specified, no runtime/data/config changes    |
| M0.4                 | Complete: GO migrations - 2; [behavior baseline](development.md#test-isolation) | This commit; source baseline `467a7e28`                    | Clean source/isolation/holistic/simplification cycle; native race, unit/browser and normal commit checks | Disposable state and controlled effects; application behavior unchanged                     |
| M1                   | Complete; qualification recorded above                                     | `905892a9`                                                 | Four clean source reviews and normal gate                                                                | Prior Go-front-door release verified; superseded by M2.1                                    |
| M2 | Complete: M2.1-M2.6 | `455c8269` (M2.5) | Native race, unit and browser checks | Shared media owner, normalization/deletion and metrics/diagnostics |
| M3 | Complete: M3.1-M3.8 | `1d8e46eb` (M3.7/M3.8) | Native race, unit and browser checks | Queue dispatch, deduplication, settlement, background titles and recall |
| M4.1-M4.2 | Complete | `87f2f2dd` | Native race, application and browser checks | Native JavaScript, canonical completion and console delivery |
| M4.3 | Complete | `c3e92133` | Native race, application and browser checks | Native preparation helpers for image, video, references and identity |
| M4.4 | Complete; M4.5 pending | `eb0b41e1` | Native race, application and browser checks | Frozen generation, public regeneration, publication and recovery |
| M4.5 / M4 exit | Complete | `5a13d838` | Native race, application and browser checks | Retained native execution, queue supervision, publication and recovery |
| M5.1–M5.7                   | Complete                                             | `d1b45643f` (M5.7)                                         | Four clean reviews on `c9de5e04`; native race/vet/filesystem, 2,589 application and 166 browser checks across full/affected runs; Node-unavailable Core-loss recovery | One artifact/health/admission/display/gallery/mobile/listener/asset proof; original guards and settled work preserved                        |
| M5.8                 | Complete: terminal and desktop application hosting                              | `df1475283`                                                | Four clean reviews; native race/vet, 2,579 retained application and 166 browser checks across full/affected runs; normal hooks                                        | Exact artifact/health/admission/availability/asset proof; original observations and receipts preserved; task cleanup complete                                                                 |
| M5.9                 | Complete: remaining domain clients and observability                            | `e5a0ccbbd`                                                | Four clean reviews on `5343a0e3`; native race/vet/filesystem, 2,550 application and 166 browser/API checks; normal hooks; Node-absent Core-loss recovery              | One artifact/health/admission/heartbeat/metrics/tools/diagnostics/asset proof; original observations, receipts and settings/workflows preserved; task cleanup complete  |
| M5.10 / M5 exit      | Complete: native application lifecycle and supervision                          | `e923c7d4e`                                                | Four clean reviews on `8374e117`; native race/vet/filesystem, current application/browser full and affected checks, normal hooks; Node-absent launcher and drain      | Exact Go roles, zero Node application processes, health/admission/native queue/authorization/assets; original observations and accepted receipts preserved; task cleanup complete                |
| M6                   | Complete: M6.1–M6.6                                                             | `58623c02b` (M6.5)                                         | Four reviews on `c4d4bd86`; native race/vet/filesystem, 2,473 unit, full/affected browser and disposable Android checks; normal hooks                                 | One artifact/health/native pages/mobile/push/asset proof; original observations, accepted receipts and settings/workflows preserved; task cleanup complete                                              |
| M7                   | Complete: M7.1–M7.8 integrated and verified                                     | `0fe4c7b2a` (final runtime)                                | Four reviews on `8bd28334b`; full native race/vet/filesystem,281 unit and full/affected84 browser checks; actual Node-unavailable launcher acceptance; eight build/update checks; normal hooks | Exact artifacts/health/admission, native docs/owner reads, served paging template and seven assets verified once; original observations, accepted receipts, settings/workflows and independent services preserved; owned cleanup complete |

Test policy: historical parity and migration qualification suites have been removed. Current testing requirements are in [development](development.md#test-isolation) and [AGENTS.md](../AGENTS.md).
