# Full application migration to Go

This is the ordered working checklist for moving Clara's application runtime from
TypeScript/Node to Go while continuing to use and deploy Clara throughout the
migration. It describes the target and remaining work, not the current architecture.

Original planning baseline: `9fbe5b4fbb1c532625e6e1b7642c0377db728e08`.
The dated M0.1 observations below distinguish the running application from ongoing
work. Refresh these facts and ownership before starting another milestone.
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

## What is already native, and what is still open

The repository already contains Go owners for storage, auth, settings, identity,
instructions, workspace files, conversations, chat context, LLM response parsing,
MCP, process execution, playbook coordination/storage, media, audio transcription,
lighting, sounds, calendar, agenda, todos, automations, automation events,
Epicure and system telemetry. Reuse them rather than translating their algorithms
again. Use `packages/storage` for shared filesystem operations.

Many package READMEs deliberately say “Core retains” callbacks, timers, streams,
model requests, aborts or subscriptions. Those are migration work, not permanent
TS exceptions. The completed tool-job lifecycle release at the baseline moved
policy into Go; physical effects and host-wide leases still run in Node Core.

The baseline has 119 API route modules and authenticated live, terminal and desktop
WebSocket entry points. Route count is a coverage checklist, not a measure of how
much business logic remains. Generated inventories must be refreshed as code changes.

### M0.1 baseline and handoff

Owner: **GO migrations - 1**, session `01a19048-5074-7820-a5e8-70208859c4e9`.
Implementation used `/home/aristath/clara-go-migration-baseline`, branch
`docs/go-migration-baseline`. Scope: this roadmap and its index link; no application
behavior changes or M1 implementation. Baseline facts and release handoffs are verified below.

Read-only baseline verified on **2026-11-05 at 10:15 UTC**, before this documentation
release. The original planning release was `9fbe5b4f`; deletion and push have since
advanced the application to `8ae1ebbd`.

| Observation                                                     | Verified state                                                                                                                                                          |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local main, local origin/main, remote main (`git ls-remote`)    | All `8ae1ebbdc33f40b438b1a5d145d6d8a4c62dd1f2`.                                                                                                                         |
| Production checkout (`clara.local`, `/var/home/aristath/clara`) | Same revision, clean tracked tree; its origin/main also matches.                                                                                                        |
| Effective installed `clara.service`                             | Active/running; `single-gpu.conf` selects Node 24.22.2 in the `clara` toolbox, executing `build/index.js`. Embeddings and system timeout drop-ins remain installed.     |
| Actual Core process                                             | Node PID `1158811`, correct executable/cwd, started at 10:12:51 UTC after the exact-revision build at 10:04:10 UTC. Systemd's main PID is its Podman wrapper.           |
| Loaded build                                                    | Entry SHA-256 `fcbed9d2abc419b3e5a91592eba5183303ae4ac868be7bfdb3b3d984b00c78c9`; loaded conversations PID `1158829` matches the built native executable byte-for-byte. |
| Brief capability verification                                   | Authenticated `/api/health`: LLM/audio healthy. `/app/overview` and its downloaded asset match the installed build.                                                     |

Full process, artifact and served-asset observations are retained on the operator
workstation in `/home/aristath/clara-m0-baseline-review/pre-docs-baseline.json`.
Push release proof is retained in `/tmp/clara-push-live-verification.log`; the
normal combined gate is `/tmp/clara-push-final-combined-gate-2.log`. Deletion
gate evidence is `/tmp/clara-hard-delete-gate-quiet.log`; its owner verified
physical deletion, late-callback rejection and the separately authorized purge.
The main working tree also has unrelated uncommitted media and lockfile edits;
they are outside this baseline and this goal. Capture contracts from the named
revision, then refresh for later releases rather than copying dirty working files.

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

## Order and tracking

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
      [Behavior baseline](go-migration-fixtures.md): source `467a7e28`, reusable
      coverage for all eight areas and an assembled-app HTTP auth/profile capture.

Exit: the next milestone has an agreed owner and a testable boundary, without
overlapping another session's work. The running release is still usable.

### M1 — Introduce the Go application host

Completed **M1.1–M1.5** by GO migrations - 1, session
`01a19048-5074-7820-a5e8-70208859c4e9`. Release
`905892a9745b645dc996e7b23b318bf9672820c2` is merged, pushed, built and verified
on production. Its worktree `clara-go-core` and branch `feat/go-core-host` are removed.
M0.4 was integrated before runtime implementation.

The final parity, isolation, holistic and simplification review round found no
further issues on the unchanged candidate. The normal commit hook passed 4,045
unit tests (3 existing skips), 261 browser tests (4 existing skips), all native
race/vet checks, types, lint, documentation and production build checks.
Controlled Go-fronted fixtures prove chat/tool completion, uploads, all three
live transports, reconnect, accepted-write reply loss and job/lease survival
across Go failure. Disposable service/launcher checks cover independent/full
restart, shutdown and rollback; see [handoff evidence](go-host-handoff.md#m1-qualification-evidence).

Production cutover followed a fresh full idle check. Go PID `1381048` owns the
public listener and one Node24 PID `1381077` owns private `127.0.0.1:3002`.
Loaded Go/native bytes match the exact build. Health, authenticated history,
anonymous history rejection and `/app/overview` passed; served
`app-Bb8rhcRM.js` matches the installed asset. Context remains 200,000. Existing
embeddings/inference settings, user data and custom playbooks were preserved.
Operator logs are in `/home/aristath/clara-go-core-review/`.

The implementation release above remains the deployed runtime revision; this
subsequent documentation record does not require another runtime restart.
Next unclaimed item at completion is **M2.1**; reconfirm ownership before starting it.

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

- [ ] **M2.1** Move authentication and profile lifecycle: users, pairing, service
      auth, sessions/cookies, logout/revocation, selected-profile guards and trusted
      request context. Preserve opaque security/profile observations after reconnect.
- [ ] **M2.2** Move settings, identity, instructions, agents and skills editing,
      workspace files, scratchpad and presence APIs/tools. Reuse native owners and
      storage; preserve permissions, path expansion, user overrides and repair.
- [ ] **M2.3** Move events, todos, agenda, calendar entry APIs and Epicure/cooking
      application adapters. Keep calendar provider synchronization single-owned until
      its M5 handoff. Do not duplicate recurrence or date policy in handlers.
- [ ] **M2.4** Move native-backed conversation/session/message/read-state APIs
      with history, privacy, search, naming and mutation side effects. Coordinate
      live aborts, queued input and cache invalidation with the still-active execution
      host. Use the new hard-delete semantics and prevent late callback resurrection.
- [ ] **M2.5** Move media/file/asset APIs and telemetry/diagnostic reads whose
      dependencies are ready. Retain authenticated references, cleanup guards and
      visibility rules. Schedule effectful generation and live activity with M3–M5.
- [ ] **M2.6** Rehost notification HTTP registration/status/logout integration
      around the push session's native owner. Transfer the sender/supervisor exactly
      once. Retain confirmed provider outcomes through local settlement failures;
      preserve the existing retry identity for ambiguous outcomes without promising
      exactly-once delivery from the provider.

Exit per group: its HTTP and tool callers use one Go owner, its TS policy/writer
path is removed, and restarting either side cannot bootstrap over known storage.

### M3 — Move complete chat, agents, tools and live execution

This is a substantial vertical slice. Current anchors include
`src/lib/server/chat/execution.ts`, `llm/agent/engine.ts`, `llm/tool-loop.ts`,
`tools/jobs/service.ts` and `chat/state-engine.ts`. Port the application host
around the existing conversations, context, response, MCP and process packages.

- [ ] **M3.1** Move model/provider request construction and streaming chat/agent
      loops: routing, selected MCP bindings, tool selection, permissions, budgets,
      steering, cancellation, context-size recovery and missing-answer recovery.
      Keep accepted effects and model-facing result identities through retries.
- [ ] **M3.2** Move context assembly, editable templates, recollections, working
      memory and media materialization. Reuse native projection and response parsing;
      preserve Unicode/word-boundary behavior currently supplied by `Intl.Segmenter`.
- [ ] **M3.3** Move the actual tool registry, schemas and callback implementations,
      argument/path preparation and result shaping. Reuse domain packages instead of
      retaining duplicate file access or policy. Trace built-in, contextual and
      dynamically discovered MCP tools against the current tool catalog.
- [ ] **M3.4** Move the execution host: physical callback dispatch, live job
      registrations, promises/continuations, host-wide resource leases, timers,
      abort/cancel handling, shutdown and result publication. Reuse native admission,
      receipts, ledger, dependency and lifecycle decisions. Transfer dispatch only
      after all callers can use the same Go execution owner.
- [ ] **M3.5** Move run state, live activity, event batching, steering queues,
      subscribers, transcript delivery and live transport producers. Preserve user
      and private-run isolation, ordering, acknowledgements and exact-run cancellation.
- [ ] **M3.6** Move saved tool-result retrieval, attachments, checkpoint recovery,
      failed-run resume and delivery acknowledgements. Reuse accepted job results;
      test lost replies, delayed publication, host/worker restart and unavailable
      records without redispatching accepted actions.
- [ ] **M3.7** Move chat queue admission/dispatch, title requests, compaction and
      recall model invocation, background scheduling and publication. Keep newer
      queued input runnable across history edits and retain source-bound guards.
- [ ] **M3.8** Cut over normal chat, generic agents and tool jobs together at a
      drained boundary. Exercise foreground chat, delegated work, queued sends,
      edit/delete during a run, reconnect, cancellation and recovery in the release.

Do not serialize TS function closures into a Go scheduler. Until this slice is
ready, keep the TS job host and its resource leases authoritative. Any temporary
Go/legacy invocation boundary uses data, stable invocation IDs and outcomes.
For nested Go jobs → legacy playbooks → Go child jobs, preserve parent linkage,
coordinator exemptions, cancellation and result receipts; test for deadlock and
duplicate effects. Retire that boundary when M4 completes.

Exit: an ordinary conversation and its tools/agents execute entirely in Go. Node
is no longer the chat execution or resource-admission authority.

### M4 — Complete playbook execution, including JavaScript

Native playbook storage, validation, interpretation, coordination and queue policy
already exist. Remaining work includes `playbooks/orchestrator-runner.ts`,
execution-driver callbacks, manual runs and the actual JavaScript engine.

- [ ] **M4.1** Move model, shell, tool, nested-playbook and media callbacks,
      execution actions, run streams and cancellation into Go. Retain existing
      run/step/output/checkpoint formats, admission, permissions and accepted results.
- [ ] **M4.2** Inventory JavaScript playbook behavior actually used by bundled and
      customized deployed workflows. Cover async helpers, module loading, filesystem
      access and the exposed `prompt`, `run`, `tool`, `magi`, `playbook`, `finish` and
      image/video helpers. Preserve required behavior currently provided by Node's
      `vm`, `require`, `process` and related globals; choose the smallest compatible
      Go-hosted execution approach from that inventory. Do not declare completion
      while a Node subprocess still runs the scripts.
- [ ] **M4.3** Replace Node dependencies in bundled `.mjs` helpers for
      `generate-clara-image`, `generate-clara-video`, `generation-references`,
      `identity-seeds` and `visual-identity`. Preserve user-customized copied recipes
      and helper settings; coordinate with their owner before updating live copies.
- [ ] **M4.4** Move image/video recipe/provider orchestration, generation and
      regeneration, output/asset publication and retained-reference cleanup. Keep
      provider effects and local publication separate so repair does not regenerate
      an already accepted output. Reuse native media and process owners.
- [ ] **M4.5** Transfer the playbook supervisor/queue once, then exercise manual,
      queued, nested, model/tool, image/video and interrupted runs. Prove restart and
      cancellation preserve useful outputs and do not repeat confirmed effects.

Exit: supported editable playbooks execute without Node, including their real
helpers and generation paths. Remove the temporary legacy execution adapter.

### M5 — Move the remaining services and device integrations

Prepare independent items in parallel with M3/M4 if owners are coordinated. Move
timers only after their effect endpoints and state owners are ready.

- [ ] **M5.1** Move automations' callback/event bridge, runtime supervisor and user
      scheduling. Move calendar provider/MCP synchronization and its recovery loop.
      Reuse native rule, event and calendar decisions; transfer each dispatcher once.
- [ ] **M5.2** Move autonomy and follow-up timers, live-busy observations and chat
      launch, then inner-voice model/chat execution. Preserve privacy, source-bound
      contributions, fairness, cancellation and resumed work.
- [ ] **M5.3** Move SOUL daily/reaction/MAGI orchestration, model requests and
      publication. Retain current user timezone, permitted maintenance windows and
      idle requirements; test scheduling outside the allowed window and after restart.
- [ ] **M5.4** Move Songya clients and automatic recall/context integration.
      Songya owns query and record embeddings. The legacy memory engine is retired
      by the user's explicit product decision; its tools, workers, settings and
      build dependency have been removed. Preserve stored memory data and accepted
      historical work. Do not recreate the retired engine or its maintenance scheduler.
- [ ] **M5.5** Move speech parameters/modes, batches, partial clips, references,
      WAV/base64 handling and playback coordination. Remove unnecessary Go → Node
      PCM → Go round trips. Move voice focus, listener lifecycle, recording,
      transcription delivery, authenticated audio routes and voice-command submission.
- [ ] **M5.6** Move sounds/breathing/lighting application choices, settings,
      lifecycle and shutdown coordination around existing native implementations.
      Preserve one owner of physical playback, capture and hardware resources.
- [ ] **M5.7** Move physical-phone display configuration/client auth, attention,
      gallery/generated media and speech forwarding. Move mobile proxy/tunnel
      headers, origin checks and revocation integration around existing auth owners.
- [ ] **M5.8** Move terminal streaming and desktop RDP/Guacamole TCP/WebSocket
      handshakes. Preserve capability/auth/profile checks, resize, disconnect cleanup
      and reconnect. A working reverse proxy alone does not complete these hosts.
- [ ] **M5.9** Move remaining activity, heartbeat, metrics, diagnostics, run-view
      projection, weather and URL-summarizer clients, plus any residual file,
      instruction, todo, event or cooking adapters. Keep the independent Rust URL
      summarizer and other external services outside the language rewrite scope.
- [ ] **M5.10** Remove the remaining notification/application timers, reconnect
      loops and Node native-worker supervisors. Preserve directory/security/profile
      guards and provider outcomes identified by the push-delivery work.

Exit: all recurring and device work is Go-hosted. Node no longer owns a timer,
provider callback, hardware resource, native-worker supervisor or application stream.

### M6 — Finish the native UI and browser boundary, in parallel

Use the UI session's current checklist as the live source for page progress. At
the M0.1 inspection, its branch includes Chat, Calendar, TODOs, Overview, Profile,
Playbooks, Runs, Desktop, Files and Media library work; Memory is next. These are reuse candidates,
not checked-off releases in this roadmap. Keep its preview servers untouched.

- [ ] **M6.1** Review and integrate completed branch pages, including expected-user
      save guards, private-run filtering and cancellation behavior. Preserve mobile
      chat usability and the agreed compact control surface.
- [ ] **M6.2** Finish Memory with editor/recall/settings;
      Skills; all nested Settings editors; Connect; Diagnostics; and More/global
      shell/navigation, including the full terminal interface.
- [ ] **M6.3** Remove imports from the old `apps/clara-web` tree. The native UI's
      `client`, `core`, `editor`, `desktop`, `notifications` and notification-worker
      entries still include TS/browser dependencies and shared React-era helpers.
      Replace/extract their chat rendering, reconnect, voice/audio, calendar/todo and
      playbook behavior before deleting their predecessors.
- [ ] **M6.4** Retire remaining application TS/TSX and duplicated shared policy in
      `packages/clara-shared`. Keep Go authoritative for permissions and persisted
      contracts. Use minimal browser JavaScript for interaction and, where needed,
      generated contracts rather than maintaining a second domain implementation.
- [ ] **M6.5** Connect every page and browser worker to Go-owned APIs/live streams.
      Preserve browser notifications, Android wrapper behavior, uploads, media,
      editing, accessibility and reconnect. Account explicitly for retained browser
      libraries such as the editor and Guacamole client.
- [ ] **M6.6** Remove the old React application, old application entry points and
      the native UI's Node API proxy after callers are gone. Serve pages/assets from
      the Go application; verify actual served assets on release.

Exit: the complete shipped interface uses the Go application. No retained TS
application helper or old React import is hidden behind the native pages.

### M7 — Remove Node and prove the whole application

Depends on M1–M6. Do not call this done while a required script or background
feature still starts Node.

- [ ] **M7.1** Close every current API inventory group: activity, agents, assets,
      audio, auth, automations, calendar, chat, chat-embeddings, desktop, diagnostics,
      display, events, files, health, identity, media, media-generations, memory,
      messages, mobile, playbook-queue, playbooks, push, runs, sessions, settings,
      skills, subconscious, system, todos, tools and users. Refresh the inventory and
      include additions. Remove the final legacy route and listener.
- [ ] **M7.2** Replace operational Node scripts: SOUL update/reactions, chat-memory
      review, Songya/calendar configuration, configured-user discovery and development
      startup. Audit all startup hooks and dynamically invoked commands, not just
      package dependencies. Retain build/test-only Node use only if explicitly recorded.
- [ ] **M7.3** Remove Node FIFO/stdio supervisors and TS `*-engine` adapters,
      obsolete worker scripts, duplicate projections and dead compatibility paths.
      Retain useful native worker protocols only where a real caller still needs them.
- [ ] **M7.4** Replace production build/start/systemd commands and container runtime
      requirements. Remove obsolete Node production dependencies, backend bundling
      and TS entry points. Keep browser asset tooling only for its actual build role.
- [ ] **M7.5** Transfer meaningful predecessor/recovery/integration coverage to the
      final implementation before removing TS tests. Exercise startup, auth/profile
      isolation, chat/tools/agents, playbooks, background work, notifications, devices
      and UI reconnect with Node unavailable to the Clara application in a controlled
      deployment environment. Do not disable unrelated external MCP services.
- [ ] **M7.6** Review restart, damaged/unavailable storage, lost publication,
      cancellation, deletion and rollback behavior across the complete application.
      Confirm there is no second writer, dispatcher or resource-lease authority.
- [ ] **M7.7** Update architecture, development, operations, configuration, API and
      feature docs to the actual Go owners. Remove stale Node instructions and record
      deliberate external/browser/build-tool exceptions.
- [ ] **M7.8** Complete the review/release loop below, push and deploy the exact
      final revision, verify revision/health/affected behavior/served assets once, and
      record the evidence. Remove only this task's authorized temporary artifacts.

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

| Milestone / item IDs | Owner / status                                                             | Integrated revision                                        | Clean review round and checks                                                                            | Release / recovery proof                                                                   |
| -------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| M0.1                 | Complete: GO migrations - 1; verified baseline and coordinated handoffs    | This documentation commit; application baseline `8ae1ebbd` | Four clean source reviews; locked formatting/docs checks                                                 | Dated process/native/health/asset snapshot above; deletion and FCM release proofs verified |
| M0.2                 | Complete: GO migrations - 2; [source inventory](go-migration-inventory.md) | This documentation commit; source baseline `6c51c7c8`      | Clean source/isolation/holistic/simplification cycle; 1292 paths reconciled; docs/format checks          | Documentation only; no application, configuration or canonical data changes                |
| M0.3                 | Complete: GO migrations - 1; [host handoff](go-host-handoff.md)            | This documentation commit; source baseline `6c51c7c8`      | Clean source/isolation/holistic/simplification cycle; locked docs/format checks                          | Documentation only; one legacy execution owner specified, no runtime/data/config changes   |
| M0.4                 | Complete: GO migrations - 2; [behavior baseline](go-migration-fixtures.md) | This commit; source baseline `467a7e28`                    | Clean source/isolation/holistic/simplification cycle; native race, unit/browser and normal commit checks | Disposable state and controlled effects; application behavior unchanged                    |
| M1                   | Planned                                                                    | —                                                          | —                                                                                                        | —                                                                                          |
| M2                   | Planned; reuse native domain owners                                        | —                                                          | —                                                                                                        | —                                                                                          |
| M3                   | Planned                                                                    | —                                                          | —                                                                                                        | —                                                                                          |
| M4                   | Planned; inventory JS compatibility early                                  | —                                                          | —                                                                                                        | —                                                                                          |
| M5                   | Planned                                                                    | —                                                          | —                                                                                                        | —                                                                                          |
| M6                   | Active UI branch; integration pending                                      | —                                                          | —                                                                                                        | —                                                                                          |
| M7                   | Blocked on completing preceding scope                                      | —                                                          | —                                                                                                        | —                                                                                          |
