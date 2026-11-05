# Remaining TypeScript and Node inventory

This is the M0.2 source inventory for [the Go migration roadmap](go-migration-roadmap.md).
It assigns existing responsibilities; it does not add a runtime, remove a capability,
or complete the later ownership/fixture/implementation milestones.

## Baseline and coverage

Baseline: `6c51c7c824b4e72d920668d438e5e0d297f114e1` (merged image adapter details,
bulk deletion and selection-race fix). All paths below are tracked at that revision. Unmerged UI work and
observed deployed customization are recorded separately, not counted as shipped main.
Generated output, node_modules, external source trees and native Go implementation
files are outside this TS/JS-family count. Their actual clients and launch commands
are included.

| Tracked area                   |    Files |
| ------------------------------ | -------: |
| `src/lib`                      |      790 |
| `src/server`                   |      220 |
| `apps/clara-web`               |      203 |
| `packages/clara-shared`        |       43 |
| `data/playbooks`               |       11 |
| `scripts`                      |       18 |
| `packages/mcp-client/testdata` |        1 |
| Root JS/TS configuration       |        5 |
| `tests/config.ts`              |        1 |
| **Total**                      | **1292** |

The census is `git ls-files '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.mjs' '*.cjs'`.
There are **547** files ending in `.test.ts`, `.test.tsx` or `.e2e.ts` and **745**
other files. `vitest.e2e.config.ts` is configuration, not an E2E test. Test-file
coverage maps to **M7.5**, with the domain's predecessor/recovery assertions transferred
alongside its owner; optional Node/browser testing is not a production-host exception.
The remaining 745 paths are explicitly listed in the responsibility groups below.
Each group's **Directory** prefixes its **Files** names. Every census path belongs
once to either that test set or one listed group: **1292 covered, 0 missing, 0 duplicate**.
Counts include available configurable code, not a claim that every export executes.

Coverage was independently checked against the named Git tree, imports/exports,
entry points and dynamic/spawn call sites. A static import graph alone misses the
[route glob](../src/server/app.ts), Vite `?url` assets, generated worker source,
`ssrLoadModule`, folder playbook execution and operator CLIs. Those paths were traced
separately below. This is a dated inventory, not a new migration registry or generator.

## Execution entries beyond ordinary imports

These entry points determine what must move; their file membership is listed in
the groups below. A child already running Go does not make its Node caller native.

| Entry / source evidence                                                                                                                        | Remaining responsibility and target                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/index.ts` → `runtime.ts`, `app.ts`, `startup.ts`, `app-websockets.ts`                                                              | HTTP, profile/auth context, readiness, upgrades and drain: **M1.1–M1.4**. `app.ts` eagerly imports **119** API route modules, including `activity/test/route.ts`. Route groups G49–G60 map the later handler handoffs.                                                                                                                                                                   |
| `src/server/startup.ts` start/stop lists                                                                                                       | Push, tool jobs, media cleanup, chat queue/compaction, recall/consolidation, voice/breathing, activity/MCP, autonomy, inner voice, follow-ups, automations, calendar sync, SOUL, playbook queue/cleanup and mobile access. Transfer each with its domain (**M2.6, M3.4–M3.7, M4.5, M5.1–M5.7**); **M1.4** must not start them twice.                                                     |
| `src/lib/server/core/go-engine.ts`; `scripts/go-{engine,store}-worker.mjs`                                                                     | Inline Node supervisor source creates a worker; Node `worker_threads`/Atomics and FIFO or ID-framed pipes bridge native owners (**M5.10/M7.3**). There are **16** `createGoQuery` call sites: audio; chat context/conversation/media; core agenda/auth/identity/settings; workspace files; instructions; MCP/sounds; lighting; LLM response; telemetry; playbook runtime files.          |
| `events/engine.ts`, `cooking/epicure.ts`, `memory/{markdown-engine,songya}.ts` under `src/lib/server/`                                         | Separate `.bin/calendar`, `.bin/epicure`, `.bin/memory` and `.bin/songya-query` child lifetimes/protocols (**M2.3, M5.4**). Cooking reads `data/cooking.json`; it is not another model implementation task.                                                                                                                                                                              |
| `src/lib/server/llm/native-request.ts`, `integrations/process-runtime.ts`, `chat/{media-engine,media-processing}.ts`, `audio/speech-stream.ts` | Additional private model request, media stream/processing/cleanup, process invoke/cleanup and audio speech/media pipes are **not** covered merely by counting worker bridges (**M3.1, M4.4, M5.5, M5.8**).                                                                                                                                                                               |
| `src/lib/server/playbooks/orchestrator-runner.ts`; bundled G25 scripts                                                                         | Reads the selected `playbook.js`, creates file-relative `require`, and runs an async wrapper with Node `vm`. Injected helpers include `prompt`, `run`, `tool`, `magi`, `playbook`/`runPlaybook`, `toolResult`, `finish`, `imageSource`/`renderImage` and `videoSource`/`renderVideo`; Node globals/module/filesystem behavior and cancellation remain real dependencies (**M4.2–M4.3**). |
| `src/lib/server/integrations/{imagegen,image-recipes}.ts`, `src/lib/server/tools/images.ts`, G25 helpers                                       | Configured helper paths select Python, shell or `process.execPath`; saved recipe pipelines can execute copied `.mjs` files. Replace Node helper dependencies and orchestration, preserve accepted provider outputs (**M4.3–M4.4**). Python image workers are external.                                                                                                                   |
| `scripts/{configure-songya,configure-calendar-sync,chat-memory-review,configured-users,soul-reactions,run-soul-update}.mjs`                    | Operational entries outside the server graph: config edits, user discovery, chat-memory review, reaction count/list/mark and SOUL execution. Some import TS directly; `run-soul-update` bundles TS with Vite then dynamically imports the temporary bundle (**M7.2, M5.1, M5.3–M5.4**).                                                                                                  |
| `scripts/{eval-cooking,try-memory-organization,eval-playbook}.mjs`                                                                             | Optional QA clients. The first two load real application TS through Vite `ssrLoadModule`; the third uses the validation HTTP API and TS runtime config. Rewire needed harnesses to native owners/APIs; retaining optional Node QA must not retain obsolete application TS (**M7.5**).                                                                                                    |
| `apps/clara-web/src/main.tsx`, `App.tsx`, `notifications/{browser,worker}.ts`; `apps/clara-web/vite.config.ts`                                 | React/browser entry, lazy routes and panels, lazy notification client and separate fixed-name `firebase-messaging-sw.js` build entry (**M6.1–M6.6**). Editor lazy imports and Guacamole `?url`/script loading are browser dependencies, not server entries.                                                                                                                              |
| `package.json`, `scripts/dev.mjs`, root/web `vite.config.ts`, `scripts/copy-react-dist.mjs`                                                    | `dev`: native builds → Node watcher → Node Core + browser dev server. `build`: native builds → web build → backend SSR bundle → copy assets. `start`/`server:start`: `node build/index.js`. Rework application launch/build in **M1.4/M7.4**; retire old browser/backend bundles in **M6.6**, retaining useful build/test tooling only.                                                  |
| `systemd/clara.service`, `systemd/clara.service.d/single-gpu.conf`, `systemd/self-update.service`, `scripts/clarabox-self-update.sh`           | Service start **and** pre-start/stop/post-stop process matching name the Node entry. The installed updater runs npm install/build alongside separate-service builds. Update all launch/cleanup assumptions in **M1.4/M7.4**; do not run its hard-reset updater as an inspection tool.                                                                                                    |

Paths shortened in the pipe row are relative to `src/lib/server/`. These are entry
anchors, not an assertion that every possible configured command has been invoked.

## Retention boundaries

1. **Browser interaction remains necessary (M6).** DOM/input, drafts, scrolling,
   clipboard, reconnect, audio playback and notification service-worker behavior
   belong in the browser. Firebase's browser SDK, pinned Guacamole and required
   editor libraries can remain browser assets. This does **not** exempt the old
   React/TSX app or the whole `clara-shared` workspace: replace/adapt their useful
   behavior and remove retired entries/imports in M6.6.
2. **Optional build/test Node can remain (M7.5).** Vite/browser bundling,
   TypeScript checks for retained browser sources, ESLint, Prettier, docs checks,
   coverage, Vitest/Playwright and test MCP fixtures are tooling. Backend watchers,
   maintenance commands and Vite-loaded application callbacks are not permanent
   exceptions. No production Node host or runtime helper remains at M7's exit.
3. **Independent services are outside this host rewrite.** Inference, Python
   image/video/ASR/TTS backends, Rust URL summarizer, Songya, display/RDP and external
   MCP providers retain their own implementations. Their Clara clients, process
   admission, authentication and lifecycle are in G11/G28–G33. An external MCP's
   use of Node does not permit Clara's own application code to remain in Node.

## Configured and unmerged scope

Read-only production observations on **2026-11-05**, while the checkout was
`0b7b05a676fde179043b8585db091bc94331a96f`, found Songya selected and memory context
enabled. The retained legacy memory selector still has source callers; its product
decision belongs to **M5.4**, not this inventory. Historical chat embedding indexing
is **not** a capability to rebuild: `chat-embeddings/index/route.ts` returns 410;
active-chat embeddings and explicit memory recall remain separate responsibilities.

The same configuration exposed eight MCP providers: searxng (external `npx`),
Firefox HTTP adapter, Python weather/EMY, HTTP wallet/Sentinel, Evolution via the
tracked Python adapter, and native Songya MCP. Calendar settings select calendars
through Evolution; migrate Clara's synchronization callbacks, not that provider.
This records configured bindings, not successful live calls to all providers.

Under `~/.clara/playbooks`, that snapshot contained **12 editable JS-family
sources**: nine byte-identical to bundled scripts, two modified helper copies
(`generation-references/files.mjs`, `identity-seeds/files.mjs`), and custom
`leds/playbook.js`. The custom playbook uses file-relative `require`, Node `fs`/`path`,
process and a Node command. A thirteenth path was a retained image-run
`artifacts/**/pipeline/krea2.mjs` copy, byte-identical to the bundled helper.
Pipeline copies can grow as jobs run; do not treat this snapshot count as a fixed
runtime total or overwrite custom files with bundled replacements. **M4.2–M4.4**
must cover both editable sources and retained pipelines/recovery. No user prompts,
credentials or private recipe content are copied here.

The UI branch is a separate snapshot: `feat/ui-refactor` at **`d157705f`**, compared
with main's baseline. It adds **72 JS-family paths absent from main**: 29 under
`apps/clara-ui`, 36 under `apps/clara-web`, five under `src`, and two root scripts.
These are not added to the 1292-path main census. `apps/clara-ui` contains six TS
entries (`client`, `core`, `desktop`, `editor`, `notifications`,
`notification-worker`), 22 Node browser-check/fixture scripts and vendored Alpine.
The other additions include extracted browser helpers and contract tests.

Its `main.go` serves templates/assets and reverse-proxies `/api/`; `core.ts` still
starts Node Core. Its `backgroundServices: false` startup option is branch-only,
absent from main's server options. `client.ts` still imports old-tree browser and
shared helpers; `desktop.ts`/`editor.ts` retain their actual browser libraries.
Reconcile this prototype in **M1.1–M1.4/M6**; it is not an already-native application
host. Carry Cookie, `X-Clara-Expected-User` and the URI-encoded optional
`X-Clara-Memory-Collection` guard across the host boundary. Preview ports were still
an older build, not evidence of `d157705f` shipping. UI and media parity must include
main's newer adapter details, bulk-delete and selection-race behavior.

An effective-unit check after production reached `6c51c7c8` confirmed Node
**24.22.2** from the explicit local installation runs `build/index.js` inside the
toolbox; pre-start, stop and post-stop still match the Node entry. The installed
`single-gpu.conf` differs from its tracked template; inspect effective units during
M1.4, rather than assuming repository templates describe the running service.

## Handoff dependencies and remaining choices

1. **One domain owner and one effect dispatcher.** M2 handlers reuse existing Go
   stores; M3/M4/M5 transfer callbacks, subscribers, timers, leases and cancellation
   once. A native queue record with a TS callback is still a TS execution dependency.
   LLM HTTP/SSE/retries, agenda scheduling, calendar reconciliation, notification
   sending and physical audio/process behavior already have native owners.
2. **Preserve caller trust and profile boundaries (M1/M2).** Main derives the local
   service marker from the socket peer before special internal-route admission.
   A Go loopback proxy must preserve original caller semantics rather than turn
   every public request into a trusted local call. Preserve auth, origin, profile,
   upload limits and disconnect propagation for HTTP and all three WebSockets.
3. **Carry accepted work and observations (M2–M5).** Preserve retained tool results,
   notification state/outcomes, source-bound publication, privacy grants, deletion
   guards and queue identities across worker/host loss. An unavailable store or
   provider snapshot is not an empty authoritative source. Do not recreate a chat
   after late work or replay an accepted tool/provider effect to repair delivery.
4. **Browser/shared code has mixed ownership (M3/M6).** Separate presentation from
   permissions, scheduling and context policy. Do not duplicate Go decisions or
   delete old-tree helpers still imported by the unmerged UI. Android's existing
   HTTP/auth/media/reconnect consumers also constrain M1/M2/M6 contracts.
5. **Later choices are bounded.** M4.2 selects the smallest Go-hosted JavaScript
   approach from actual bundled/custom behavior; M5.4 explicitly decides retained
   legacy-memory support. M0.3 supplies the first host's detailed ownership/cutover
   map; M0.4 supplies fixtures. None is completed by this file census. No inventoried
   file is left in an unowned miscellaneous bucket.

## Responsibility map

Targets are roadmap item IDs. A group with multiple targets spans actual application,
callback or browser boundaries; it is not permission to start multiple writers.
Reuse the existing native owner named beside each group. Filesystem work belongs to
[storage](../packages/storage/README.md). Domain policy already in Go is not another
translation task. HTTP module details remain in the [API inventory](api-routes.md);
model-facing names/schemas remain in the [tool catalog](tool-catalog.md).

### G01 — Test harnesses and captured-predecessor runners

**Target:** M7.5. **Existing owner/boundary:** Domain Go tests and browser harnesses.

Imported by test suites, not normal startup; includes disposable-data stores, mock providers, fresh-process recovery fixtures and controlled live-test launchers. Keep meaningful coverage while replacing TS harness dependencies.

**Directory:** `./`. **Files (20):**

`apps/clara-web/src/test/render.tsx`, `packages/mcp-client/testdata/server.mjs`,
`scripts/tests/live_clara_subconcious.mjs`, `src/lib/server/automations/test-support.ts`,
`src/lib/server/chat/file-test-support.ts`,
`src/lib/server/chat/mutation-predecessor-comparison.ts`,
`src/lib/server/chat/run-predecessor-comparison.ts`,
`src/lib/server/chat/tool-policy-predecessor-comparison.ts`,
`src/lib/server/core/app-store/test-support.ts`,
`src/lib/server/core/settings-query.test-support.ts`, `src/lib/server/lighting/test-sdk.ts`,
`src/lib/server/llm/http-test-support.ts`, `src/lib/server/presence/test-fixtures.ts`,
`src/lib/server/todos/test-support.ts`, `src/lib/server/tools/jobs/test-support.ts`,
`src/lib/server/tools/workflows/test-support.ts`, `src/server/test-embeddings.ts`,
`src/server/test-server.ts`, `tests/config.ts`, `vitest.setup.ts`

### G02 — Residual and test-only facades

**Target:** M7.3; M7.5. **Existing owner/boundary:** conversations, chat-context, playbook-runtime.

The baseline import/call search finds no callers for `reasoning-text.ts` or `app-store/mappers.ts`, and only test callers for the other four. Preserve useful regression assertions; reconcile external/custom and unmerged UI callers before removing wrappers.

**Directory:** `src/lib/server/`. **Files (6):**

`chat/context-diagnostics.ts`, `chat/reasoning-text.ts`, `chat/tool-result-reference.ts`,
`core/app-store/mappers.ts`, `core/time.ts`, `playbooks/validation.ts`

### G03 — HTTP application and lifecycle

**Target:** M1.1–M1.4; M7.4. **Existing owner/boundary:** auth, settings and existing background owners.

index → runtime → app/startup establishes HTTP admission, size limits, cookie/error adaptation, trusted loopback marker, profile context and service drain. app eagerly mounts route modules with import.meta.glob. Forwarding must preserve original caller trust; a loopback proxy peer is not itself a new authorization grant.

**Directory:** `src/`. **Files (14):**

`lib/server/core/shutdown.ts`, `lib/server/http-kit.ts`, `lib/server/http.ts`,
`server/app-websockets.ts`, `server/app.ts`, `server/body-limit.ts`, `server/cookies.ts`,
`server/index.ts`, `server/local-service-request.ts`, `server/route-adapter.ts`,
`server/runtime.ts`, `server/shutdown.ts`, `server/startup.ts`, `server/websockets.ts`

### G04 — Live, terminal and desktop hosts

**Target:** M1.3; M3.5; M5.8. **Existing owner/boundary:** conversations, process-runtime; external RDP/Guacamole.

app-websockets attaches authenticated upgrades. Core currently owns live replay/subscriptions/acks and terminal/desktop socket lifetimes; native PTY execution is already Go. Preserve origin/profile checks and disconnection cleanup, initially by explicit forwarding.

**Directory:** `src/`. **Files (5):**

`lib/server/desktop/config.ts`, `lib/server/desktop/protocol.ts`, `server/desktop.ts`,
`server/live.ts`, `server/terminal.ts`

### G05 — Shared native-process transport

**Target:** M5.10; M7.3. **Existing owner/boundary:** Existing domain executables.

createGoQuery owns Node worker_threads, synchronous Atomics and async replies, failure/reconnect distinction, special numeric values and FIFO/ID-framed child pipes. Remove with last caller; owner handoffs must carry retained observations/outcomes rather than initialize a second writer. The inline supervisor string inside go-engine.ts is also Node execution.

**Directory:** `./`. **Files (4):**

`scripts/go-engine-worker.mjs`, `scripts/go-store-worker.mjs`, `src/lib/server/core/go-engine.ts`,
`src/lib/server/core/go-values.ts`

### G06 — Authentication, users and request context

**Target:** M2.1. **Existing owner/boundary:** auth; identity for profile seeding.

HTTP login/logout/mobile and app middleware call these facades. Native auth already owns credentials, pairing and profile records; TS retains cookies/service-token checks, AsyncLocalStorage user selection, root/security/profile observations and pending publications.

**Directory:** `src/lib/server/core/`. **Files (6):**

`auth-engine.ts`, `auth.ts`, `paths.ts`, `service-auth.ts`, `user-id.ts`, `users.ts`

### G07 — Configuration and application roots

**Target:** M1.1; M2.2. **Existing owner/boundary:** settings.

settings/device routes apply merged device/profile settings to running consumers. Preserve prepared-save retries/observations and config-file path expansion. runtime-config reads data/runtime.json; device-settings is also imported by standalone configuration CLIs outside the HTTP graph.

**Directory:** `src/lib/server/`. **Files (10):**

`core/app-root.ts`, `core/device-settings.ts`, `core/overlay.ts`, `core/runtime-config.ts`,
`core/settings-engine.ts`, `core/settings-validation.ts`, `core/settings.ts`, `core/timeout.ts`,
`core/workspace.ts`, `records.ts`

### G08 — Identity, instructions and workspace adapters

**Target:** M2.2. **Existing owner/boundary:** identity, instructions, workspace-files, storage.

Agent/skill/identity/file HTTP and model tools call existing native owners. TS supplies authenticated scopes, prompt rendering, locale sorting, byte streams, pending writes and error shaping; do not port native persistence/normalization again.

**Directory:** `src/lib/server/`. **Files (15):**

`core/identity-engine.ts`, `core/identity.ts`, `files/atomic.ts`, `files/records.ts`,
`files/workspace-engine.ts`, `files/workspace.ts`, `instructions/agents.ts`,
`instructions/engine.ts`, `instructions/magi.ts`, `instructions/skills.ts`, `scratchpad.ts`,
`scratchpad/engine.ts`, `scratchpad/files.ts`, `scratchpad/paths.ts`, `scratchpad/types.ts`

### G09 — Presence and weather context

**Target:** M2.2; M5.9. **Existing owner/boundary:** identity; external weather MCP.

Presence history already uses identity; TS renders context and retrieves weather through configured tools. Rehost auth/context and weather client decisions without replacing the independent weather provider.

**Directory:** `src/lib/server/presence/`. **Files (4):**

`context.ts`, `engine.ts`, `store.ts`, `weather.ts`

### G10 — Agenda, event and TODO adapters

**Target:** M2.3. **Existing owner/boundary:** agenda, calendar, todos, automation-events.

Calendar/todo HTTP and tool callbacks share agendaQuery. Date/recurrence, canonical records and outbox decisions are native; Core owns user context, local function facades and wakes. Reuse one agenda owner.

**Directory:** `src/lib/server/`. **Files (14):**

`calendar/entries.ts`, `core/agenda-engine.ts`, `events/context.ts`, `events/engine.ts`,
`events/model.ts`, `events/outbox.ts`, `events/records.ts`, `events/storage-engine.ts`,
`events/store.ts`, `todos/context.ts`, `todos/engine.ts`, `todos/outbox.ts`, `todos/store.ts`,
`todos/types.ts`

### G11 — Calendar provider synchronization

**Target:** M5.1. **Existing owner/boundary:** calendar/sync in agenda; external Evolution MCP.

startCalendarSync polls and invokes MCP snapshot/write callbacks, cancellation and status presentation; Go already reconciles two-way records/link files. Preserve selected calendars and one synchronization supervisor.

**Directory:** `src/lib/server/calendar/`. **Files (1):**

`sync.ts`

### G12 — Automation callback/event host

**Target:** M2.3; M5.1. **Existing owner/boundary:** automations in agenda, automation-events.

HTTP/tools, startup and activity bridge enter native rules/runs/outbox/effect coordination. Native agenda already owns scheduling/dispatch decisions and timers; Core still supplies activity subscriptions, callback execution, notifications/todos/model calls and reconnect/drain.

**Directory:** `src/lib/server/automations/`. **Files (10):**

`clara-events.ts`, `engine.ts`, `evaluator.ts`, `event-outbox.ts`, `execution.ts`, `files.ts`,
`reschedule-signal.ts`, `runtime.ts`, `store.ts`, `users.ts`

### G13 — Conversation records and application mutations

**Target:** M2.4; M3.5. **Existing owner/boundary:** conversations.

Session/message/privacy/read/search APIs and execution share native documents, IDs, lexical search and mutations. TS retains error wrappers, public read tokens, cache/subscriber invalidation, unlock grants and live cancellation. Physical deletion must settle actions and preserve deleted identity/queue guards, not recreate a file from late work.

**Directory:** `src/lib/server/chat/`. **Files (17):**

`compact-view.ts`, `conversation-engine.ts`, `document-changes.ts`, `document.ts`,
`file-records.ts`, `file-store.ts`, `internal-sessions.ts`, `markdown.ts`, `message-projection.ts`,
`message-reader.ts`, `messages.ts`, `mutation-engine.ts`, `privacy.ts`, `read-state.ts`,
`search.ts`, `sessions.ts`, `state-engine.ts`

### G14 — Foreground execution and model turns

**Target:** M3.1; M3.5; M3.8. **Existing owner/boundary:** conversations, llm-response.

runner/execution/assistant-turn coordinate foreground/private turns, context, steering, accepted effects and live callbacks. Go already sends model HTTP and parses responses; TS chooses prompts/settings, drives tool/agent loops and publishes application effects. Keep this with the execution host until drained cutover.

**Directory:** `src/lib/server/`. **Files (34):**

`chat/advanced-tools.ts`, `chat/assistant-content.ts`, `chat/assistant-turn.ts`,
`chat/continuation.ts`, `chat/execution.ts`, `chat/model-request.ts`, `chat/model-templates.ts`,
`chat/reasoning-buffer.ts`, `chat/request-budget.ts`, `chat/runner.ts`, `chat/source-output.ts`,
`chat/start-conversation.ts`, `chat/think-wrapper.ts`, `chat/tool-execution.ts`,
`chat/tool-exposure.ts`, `core/agent-busy.ts`, `integrations/llm.ts`,
`integrations/subconcious-activity.ts`, `integrations/subconcious.ts`, `llm/agent/decode.ts`,
`llm/agent/delta.ts`, `llm/agent/engine.ts`, `llm/agent/execute.ts`, `llm/agent/history.ts`,
`llm/agent/tool-call-accumulator.ts`, `llm/chat-deltas.ts`, `llm/loop-protected-chat.ts`,
`llm/native-request.ts`, `llm/protocol-text.ts`, `llm/repetition-guard.ts`,
`llm/response-engine.ts`, `llm/strings.ts`, `llm/tool-loop.ts`, `llm/xml-tool-calls.ts`

### G15 — Context, recollection and media materialization

**Target:** M3.2. **Existing owner/boundary:** chat-context, conversations, llm-response.

context/system-context build prompts and resolve authorized media; native calculation already owns budgets, selection, projection and compaction decisions. Keep Intl.Segmenter word boundaries, templates, settings/metadata and actual image/video/embedding I/O while rehosting.

**Directory:** `src/lib/server/chat/`. **Files (12):**

`context-budget.ts`, `context-engine.ts`, `context-preview.ts`, `context-snapshot.ts`,
`context-template.ts`, `context.ts`, `message-embeddings.ts`, `related-memories.ts`,
`rolling-context.ts`, `system-context.ts`, `video-frames.ts`, `working-memory.ts`

### G16 — Queue dispatch, compaction and titles

**Target:** M3.7. **Existing owner/boundary:** conversations, chat-context.

Durable queue/admission and summary eligibility already belong to Go. message-queue and compaction-service retain scheduling, model invocation, cache notifications and source-bound publication; title requests and recall calls must move with their host.

**Directory:** `src/lib/server/chat/`. **Files (5):**

`compaction-service.ts`, `compaction.ts`, `message-queue.ts`, `queue-store.ts`, `titles.ts`

### G17 — Live run state and history projection

**Target:** M3.5. **Existing owner/boundary:** conversations.

run-state/registry/stream keep live objects, aborts, event batching, indexed subscribers and NDJSON adapters around native run transitions. observability projects these records for foreground/private run views.

**Directory:** `src/lib/server/`. **Files (8):**

`chat/run-engine.ts`, `chat/run-registry.ts`, `chat/run-state.ts`, `chat/run-stream.ts`,
`observability/activity.ts`, `observability/chat-run-history.ts`, `observability/runs-view.ts`,
`subconscious/inspector.ts`

### G18 — Accepted tool results and checkpoint delivery

**Target:** M3.6. **Existing owner/boundary:** conversations, chat-context, media.

Retain result ownership, archived attachments, result retrieval and accepted action/job identities across reply loss. Checkpoint recovery reuses completed effects; it must not redispatch a tool because local delivery/acknowledgement failed.

**Directory:** `src/lib/server/`. **Files (8):**

`chat/recovery.ts`, `chat/tool-checkpoints.ts`, `chat/tool-job-delivery.ts`,
`chat/tool-job-failures.ts`, `chat/tool-policy.ts`, `chat/tool-result-files.ts`,
`chat/tool-results-engine.ts`, `tools/result-context.ts`

### G19 — Tool registry and application callbacks

**Target:** M3.3; M4.1; M5.5–M5.9. **Existing owner/boundary:** Native domains; conversations for permissions/normalization.

registry/contextual expose builtin and contextual tools, apply schemas/permissions/argument paths and invoke domain integrations. images/videos/playbooks enter M4, speech/display/devices M5; those effects are dependencies, not duplicated Go algorithms. memory/markdown-memory tools are gated by the explicit legacy selector.

**Directory:** `src/lib/server/tools/`. **Files (43):**

`argument-normalization.ts`, `argument-paths.ts`, `automations.ts`, `autonomy.ts`, `chat-files.ts`,
`chat.ts`, `content.ts`, `contextual.ts`, `cooking.ts`, `display.ts`, `docs.ts`, `events.ts`,
`execution-policy.ts`, `filesystem.ts`, `follow-up.ts`, `images.ts`, `inner-voice.ts`,
`isolated-agent.ts`, `jobs.ts`, `lighting.ts`, `loops.ts`, `markdown-memory.ts`, `media.ts`,
`memory.ts`, `notifications.ts`, `output-limit.ts`, `permissions.ts`, `playbooks.ts`, `presence.ts`,
`recognition.ts`, `registry.ts`, `schedule-schema.ts`, `scratchpad.ts`, `shell.ts`, `sounds.ts`,
`speech-parameters.ts`, `speech.ts`, `subconcious.ts`, `subconscious-topics.ts`, `todos.ts`,
`types.ts`, `videos.ts`, `working-memory.ts`

### G20 — Tool-job execution and workflow host

**Target:** M3.4; M3.6; M3.8. **Existing owner/boundary:** conversations.

Native jobs/workflows own durable records, admission, dependency and lifecycle decisions. TS executor/service/backend retains real callbacks, promises, polling, abort handles, workflow continuations and process-wide resource leases. Do not start a second dispatcher or lease manager when moving HTTP.

**Directory:** `src/lib/server/tools/`. **Files (16):**

`jobs/backend.ts`, `jobs/executor.ts`, `jobs/files.ts`, `jobs/invocation.ts`, `jobs/model.ts`,
`jobs/outcome.ts`, `jobs/records.ts`, `jobs/runtime-policy.ts`, `jobs/runtime-store.ts`,
`jobs/service.ts`, `jobs/store.ts`, `workflows/coordinator.ts`, `workflows/engine.ts`,
`workflows/runtime.ts`, `workflows/spec.ts`, `workflows/store.ts`

### G21 — Media application integration

**Target:** M2.5; M4.4. **Existing owner/boundary:** media, process-runtime, audio-transcription.

Uploads/library/reference discovery and response streaming wrap native storage, filtering, deletion planning and processing. TS gathers chat/playbook references, drives generation/regeneration and backend cleanup, retains pending publication and provides live views. Include merged adapter details and bulk deletion; current image/video orchestration depends on playbooks.

**Directory:** `src/lib/server/`. **Files (15):**

`chat/assets.ts`, `chat/media-catalog.ts`, `chat/media-deletion.ts`, `chat/media-engine.ts`,
`chat/media-generation.ts`, `chat/media-library.ts`, `chat/media-processing.ts`,
`chat/media-records.ts`, `chat/media-references.ts`, `chat/media-regeneration.ts`,
`chat/media-response.ts`, `integrations/image-recipes.ts`, `integrations/imagegen.ts`,
`integrations/video-config.ts`, `integrations/videogen.ts`

### G22 — Native notification application boundary

**Target:** M2.6; M5.10. **Existing owner/boundary:** conversations native delivery, auth, storage.

Go already owns publication, subscription policy, scheduling, FCM OAuth/sending and settlement. TS supplies HTTP/cookies/activity and supervises opaque native state through conversationStateQuery. Transfer this supervisor once, preserving directory/file/auth observations and accepted outcomes; do not write another sender.

**Directory:** `src/lib/server/notifications/`. **Files (6):**

`constants.ts`, `firebase.ts`, `push-store.ts`, `push.ts`, `runtime.ts`, `system-channel.ts`

### G23 — Playbook definitions, execution adapters and queue host

**Target:** M4.1; M4.5. **Existing owner/boundary:** playbook-runtime, conversations.

Definitions, runtime files, validation/interpretation, admission and checkpoints are native. TS keeps current-user APIs, folder byte operations, model/shell/tool/media callbacks, run streams, queue supervision, cancellation and shutdown. Nested jobs/playbooks share the existing execution resource owner.

**Directory:** `src/lib/server/playbooks/`. **Files (39):**

`access.ts`, `activity.ts`, `agent-tool-context.ts`, `cleanup.ts`, `definition-engine.ts`,
`definitions.ts`, `durable-run-state.ts`, `execution-actions.ts`, `execution-driver.ts`,
`execution-engine.ts`, `execution-format.ts`, `execution-types.ts`, `executor.ts`,
`folder-files.ts`, `hash.ts`, `image-render.ts`, `image-tool-definition.ts`, `input-values.ts`,
`interpretation-engine.ts`, `live-run-streams.ts`, `llm-tokens.ts`, `manual-runs.ts`,
`nested-playbook.ts`, `queue-worker.ts`, `queue.ts`, `result.ts`, `run-guard.ts`, `runner.ts`,
`runtime-files/engine.ts`, `runtime-files/files.ts`, `runtime-files/records.ts`,
`runtime-files/retention.ts`, `runtime-files/store.ts`, `shell-step.ts`, `step-control.ts`,
`step-output.ts`, `substitute.ts`, `tool-step.ts`, `video-render.ts`

### G24 — Editable JavaScript engine

**Target:** M4.2. **Existing owner/boundary:** playbook-runtime supplies interpretation/checkpoint decisions.

orchestrator-runner reads selected playbook.js, creates require relative to that file and executes an async function with Node vm.runInThisContext. Real Node globals remain available; injected process.env/exit, prompt/run/tool/magi/playbook/finish and image/video helpers are used product capabilities. Select the smallest Go-hosted replacement from actual bundled/custom use; no Node child may remain as the final JS host.

**Directory:** `src/lib/server/playbooks/`. **Files (1):**

`orchestrator-runner.ts`

### G25 — Bundled editable recipes and Node helper programs

**Target:** M4.2–M4.4. **Existing owner/boundary:** playbook-runtime/media; external Krea/video workers.

Five playbook.js entries and six .mjs helpers are read or invoked by folder recipes, not normal TS imports. files/identity helpers perform filesystem, argv/stdin/output and provider orchestration; image helpers invoke the Python backend. Rehost actual Node dependencies while preserving editable workflows, saved outputs and user overrides.

**Directory:** `data/playbooks/`. **Files (11):**

`generate-clara-image/files.mjs`, `generate-clara-image/krea2.mjs`,
`generate-clara-image/playbook.js`, `generate-clara-video/files.mjs`,
`generate-clara-video/playbook.js`, `generation-references/files.mjs`,
`generation-references/playbook.js`, `identity-seeds/files.mjs`, `identity-seeds/playbook.js`,
`visual-identity/identity.mjs`, `visual-identity/playbook.js`

### G26 — Autonomy, follow-ups and inner voice

**Target:** M5.2. **Existing owner/boundary:** conversations.

Startup/control tools schedule self-directed work, select scoped internal sessions, launch models/chat and retain live busy/fairness/cancellation state. Native schedule/topic/contribution policy is already reused. Preserve private-run isolation and source observations.

**Directory:** `src/lib/server/`. **Files (12):**

`autonomy/cycle-work.ts`, `autonomy/schedule.ts`, `autonomy/scheduler.ts`, `autonomy/service.ts`,
`autonomy/sessions.ts`, `autonomy/topics.ts`, `chat/follow-up-store.ts`, `chat/follow-ups.ts`,
`inner-voice/instructions.ts`, `inner-voice/playbook-policy.ts`, `inner-voice/service.ts`,
`inner-voice/store.ts`

### G27 — SOUL maintenance application host

**Target:** M5.3. **Existing owner/boundary:** identity, conversations.

update/proposal/reactions retain daily timers, permitted maintenance windows, MAGI/model execution and acknowledged identity publication around native identity/reaction decisions.

**Directory:** `src/lib/server/soul/`. **Files (3):**

`proposal.ts`, `reactions.ts`, `update.ts`

### G28 — Active Songya and configurable legacy memory

**Target:** M5.4; M3.2. **Existing owner/boundary:** Songya Go binaries, native Markdown memory, chat-context.

Recall/context/embeddings and maintenance remain application-hosted. songya invokes .bin/songya-query; active.ts and factory guard the retained legacy engine. Legacy modules still have callers behind explicit configuration: do not infer retirement from the deployed Songya selection or recreate their native algorithms.

**Directory:** `src/lib/server/`. **Files (30):**

`embeddings.ts`, `memory/active.ts`, `memory/agent.ts`, `memory/config.ts`,
`memory/consolidation-ledger.ts`, `memory/consolidation-service.ts`, `memory/consolidation.ts`,
`memory/context.ts`, `memory/dedup.ts`, `memory/factory.ts`, `memory/identity.ts`,
`memory/markdown-config.ts`, `memory/markdown-engine.ts`, `memory/markdown.ts`, `memory/model.ts`,
`memory/observations.ts`, `memory/organization.ts`, `memory/provenance.ts`, `memory/recall.ts`,
`memory/record-digest.ts`, `memory/records.ts`, `memory/revision-candidates.ts`,
`memory/revision-model.ts`, `memory/revision-publication.ts`, `memory/revision-schema.ts`,
`memory/songya.ts`, `memory/store.ts`, `memory/utils.ts`, `memory/values.ts`,
`memory/vocabulary-context.ts`

### G29 — Audio, voice focus and speech application wiring

**Target:** M5.5. **Existing owner/boundary:** audio-transcription/host, media, process-runtime.

Native audio already owns capture, playback, ASR/TTS transport, meters and physical-resource locking. Core retains authenticated stream consumers, selected devices, focus/listener lifecycle, voice-command chat submission, clip/reference publication and speech choices. Private audio pipes are additional execution entries beyond worker bridges.

**Directory:** `src/lib/server/`. **Files (23):**

`audio/capture.ts`, `audio/config.ts`, `audio/engine.ts`, `audio/level-stream.ts`,
`audio/listen.ts`, `audio/meters.ts`, `audio/session-changes.ts`, `audio/speech-stream.ts`,
`audio/transcription.ts`, `audio/types.ts`, `audio/voice-command.ts`, `audio/voice-focus.ts`,
`audio/voice-listener.ts`, `chat/voice-settings.ts`, `integrations/asr.ts`,
`integrations/audio-input.ts`, `integrations/audio-output.ts`,
`integrations/audio-playback-events.ts`, `integrations/input-meter.ts`,
`integrations/playback-meter.ts`, `integrations/speech-http.ts`, `integrations/speech-replay.ts`,
`integrations/tts.ts`

### G30 — Sounds, breathing and lighting application choices

**Target:** M5.6. **Existing owner/boundary:** sounds, lighting, audio-transcription/host.

Native owners implement sound lookup/preparation, lighting validation/frames/OpenRGB and playback/capture. TS retains callback receipts, coordinated speech/breathing choices, settings application and lifecycle; keep one physical owner.

**Directory:** `src/lib/server/`. **Files (9):**

`integrations/breathing-output.ts`, `integrations/breathing-presets.ts`,
`integrations/breathing.ts`, `integrations/sound-breathing.ts`, `integrations/sound-duration.ts`,
`integrations/sound-library.ts`, `integrations/sound-renderer.ts`, `integrations/sounds-engine.ts`,
`lighting/engine.ts`

### G31 — Phone access, display and media forwarding

**Target:** M2.1; M5.7. **Existing owner/boundary:** auth, media, audio-transcription; external display host.

Pairing/grants/device records are native. TS retains authenticated HTTP/cookie handling, selected-profile context, tunnel/proxy headers, revocation integration and physical-phone display/gallery/speech forwarding.

**Directory:** `src/lib/server/`. **Files (8):**

`display/client.ts`, `display/gallery.ts`, `display/generated-media.ts`, `mobile/access.ts`,
`mobile/devices.ts`, `mobile/index.ts`, `mobile/pairing.ts`, `mobile/proxy.ts`

### G32 — MCP and shell/process integration

**Target:** M3.3; M3.4; M5.8. **Existing owner/boundary:** mcp-client, process-runtime.

Native MCP owns transports/discovery/leases; native process owns actual shell/direct commands and PTYs. Core retains selected bindings, localized tool exposure, settings/cancellation, host-wide admission and result/media delivery. Private request/cleanup children and configured external MCP processes must remain accounted for.

**Directory:** `src/lib/server/integrations/`. **Files (6):**

`mcp-engine.ts`, `mcp-pool.ts`, `mcp.ts`, `process-runtime.ts`, `shell-exec.ts`, `shell.ts`

### G33 — Telemetry, diagnostics and URL summarizer clients

**Target:** M5.9. **Existing owner/boundary:** system-telemetry; independent Rust URL summarizer.

Core adds application busy flags, authenticated activity/system reads and provider configuration around native telemetry. URL content fetch/summarization lives in the separate service; migrate only the Clara client.

**Directory:** `src/lib/server/`. **Files (4):**

`content/url-summarizer-client.ts`, `observability/gpu-power.ts`, `observability/system-metrics.ts`,
`observability/telemetry-engine.ts`

### G34 — Shared application handle/type facade

**Target:** M2.1; M4.1. **Existing owner/boundary:** auth, playbook-runtime.

app-store/index exposes native pairing/playbook handles used by HTTP, tools and maintenance. Its types remain compile-time contracts. Moving a caller must use the same native owner, not open another store; residual row mappers are listed separately.

**Directory:** `src/lib/server/core/app-store/`. **Files (2):**

`index.ts`, `types.ts`

### G35 — Shared contract reexports and streams

**Target:** M2.1–M2.2; M3.2–M3.5; M4.1; M6.4. **Existing owner/boundary:** auth, settings, instructions, conversations, llm-response, chat-context, playbook-runtime.

Auth/settings/agent reexports follow M2.1–M2.2; chat, tool and stream contracts follow M3.2–M3.5; playbook types follow M4.1. These cross browser and Core boundaries. Preserve current content/events and remove TS reexports with their callers in M6.4; reuse authoritative Go contracts instead of copying domain policy into the browser.

**Directory:** `src/lib/`. **Files (10):**

`chat-stream.ts`, `playbook-run-view.ts`, `types/agents.ts`, `types/chat.ts`,
`types/playbook-execution.ts`, `types/playbook.ts`, `types/session.ts`, `types/settings.ts`,
`types/tools.ts`, `types/user.ts`

### G36 — Shared TS workspace

**Target:** M3.1–M3.3; M6.3–M6.4. **Existing owner/boundary:** Existing Go policy owners; browser interaction.

clara-shared is a private source-exported workspace, not an external SDK. It mixes HTTP/live clients, content/stream helpers, formatting/editor settings and domain policy/types (permissions, schedules, sounds, reasoning). Both Core and browser import the barrel: separate needed browser interaction from policy already owned by Go before removing TS.

**Directory:** `packages/clara-shared/src/`. **Files (35):**

`activity-heartbeat.ts`, `args.ts`, `autonomy-settings.ts`, `chat-brain.ts`, `chat-compaction.ts`,
`chat-content.ts`, `chat-context.ts`, `client-id.ts`, `client.ts`, `code-editor-language.ts`,
`errors.ts`, `format.ts`, `index.ts`, `live.ts`, `local-datetime.ts`, `media-generation.ts`,
`model-capabilities.ts`, `objects.ts`, `playbook-inputs.ts`, `reasoning-segments.ts`,
`reasoning.ts`, `runtime-data.ts`, `segments.ts`, `settings-form.ts`, `slash-commands.ts`,
`soul.ts`, `sounds.ts`, `speech.ts`, `streams.ts`, `strings.ts`, `subconscious-inspector.ts`,
`todo-search.ts`, `tool-intent-guard.ts`, `tool-permissions.ts`, `types.ts`

### G37 — React browser shell and client

**Target:** M6.1–M6.3; M6.6. **Existing owner/boundary:** Go host eventually serves replacement browser assets.

main.tsx mounts App/AuthGate/providers; App lazily loads routes, shell owns navigation/terminal and live-client owns shared connections. Existing browser configuration/session/draft/reconnect behavior must survive native UI integration. Old React entry/config/theme is retired after replacements, not a permanent browser exception.

**Directory:** `apps/clara-web/src/`. **Files (23):**

`App.tsx`, `LiveConnection.tsx`, `client.ts`, `dirty-state.ts`, `format.ts`, `live-client.ts`,
`main.tsx`, `query-client.ts`, `query-keys.ts`, `route-recovery.ts`, `runtime-config.ts`,
`session-storage.ts`, `shell/AppShell.tsx`, `shell/MoreScreen.tsx`, `shell/NavDrawer.tsx`,
`shell/NavRow.tsx`, `shell/SystemBar.tsx`, `shell/TerminalPane.tsx`, `shell/TopBar.tsx`,
`shell/header-actions.tsx`, `shell/nav-items.ts`, `theme.ts`, `vite-env.d.ts`

### G38 — React components and UI widgets

**Target:** M6.1–M6.2; M6.6. **Existing owner/boundary:** Browser.

Current components supply profile/auth, recurrence/schedule editors, code editing, errors and form controls. Reconcile completed native pages and preserve editing/auth guards/accessibility before retiring the React implementations.

**Directory:** `apps/clara-web/src/`. **Files (26):**

`components/AuthGate.tsx`, `components/CodeEditor.tsx`, `components/DataState.tsx`,
`components/EventScheduleEditor.tsx`, `components/FolderPlaybookEditor.tsx`,
`components/MetricCard.tsx`, `components/ProfileSwitcher.tsx`, `components/RecurrenceEditor.tsx`,
`components/RouteErrorBoundary.tsx`, `components/auth-context.ts`, `ui/Badge.tsx`, `ui/Button.tsx`,
`ui/Checkbox.tsx`, `ui/Heading.tsx`, `ui/IconButton.tsx`, `ui/Menu.tsx`, `ui/Modal.tsx`,
`ui/SegmentedControl.tsx`, `ui/Select.tsx`, `ui/Sheet.tsx`, `ui/Slider.tsx`, `ui/Spinner.tsx`,
`ui/Text.tsx`, `ui/TextInput.tsx`, `ui/Textarea.tsx`, `ui/index.ts`

### G39 — Chat browser interaction

**Target:** M6.3; M6.5–M6.6. **Existing owner/boundary:** Browser; Go owns persisted/execution state.

Chat/composer/message/session components own rendering, drafts, attachments, voice focus/meters, PCM playback, read receipts, reactions, privacy, reconnect and scrolling. UI branch extracts additional pure helpers; do not delete old-tree imports while that branch still uses them.

**Directory:** `apps/clara-web/src/features/chat/`. **Files (47):**

`ChatActions.tsx`, `ChatContextInspector.tsx`, `ChatScreen.tsx`, `ChatSettingsSheet.tsx`,
`audio-level.ts`, `composer/AssetMenu.tsx`, `composer/AudioLevelMeter.tsx`, `composer/Composer.tsx`,
`composer/EmojiTextarea.tsx`, `composer/InputMeter.tsx`, `composer/PendingAttachments.tsx`,
`composer/PlaybackMeter.tsx`, `composer/SlashPanel.tsx`, `composer/SlashSuggestions.tsx`,
`composer/emoji.ts`, `composer/slash-types.ts`, `markdown.ts`, `message-utils.ts`,
`messages/ActivityGroup.tsx`, `messages/ChatMediaPreview.tsx`, `messages/ExternalContextParts.tsx`,
`messages/MessageActions.tsx`, `messages/MessageAudio.tsx`, `messages/MessageImages.tsx`,
`messages/MessageList.tsx`, `messages/MessagePartView.tsx`, `messages/MessageProse.tsx`,
`messages/MessageRow.tsx`, `messages/MessageVideo.tsx`, `messages/ReactionRow.tsx`,
`messages/SfxPart.tsx`, `messages/SpeechPlayer.tsx`, `messages/StructuredToolParts.tsx`,
`messages/ToolReceipt.tsx`, `messages/activity-groups.ts`, `playback-level.ts`,
`session-context.tsx`, `sessions/DeleteSessionModal.tsx`, `sessions/PrivacySessionModal.tsx`,
`sessions/Recents.tsx`, `sessions/RenameSessionModal.tsx`, `sessions/SessionRow.tsx`,
`use-chat-activity.ts`, `use-read-receipts.ts`, `use-voice-focus.ts`, `use-voice-status.ts`,
`voice-pause-storage.ts`

### G40 — Other browser feature panels and routes

**Target:** M6.1–M6.2; M6.5–M6.6. **Existing owner/boundary:** Browser; native domain APIs.

Calendar/TODO/automation, files, playbooks, runs, profile, media, memory, settings, diagnostics, connect, desktop and subconscious screens call existing APIs. Main still ships React; branch-complete native pages require parity/integration, including newer media actions.

**Directory:** `apps/clara-web/src/`. **Files (35):**

`features/automations/AutomationRulesPanel.tsx`, `features/media/GenerationReferences.tsx`,
`features/media/GenerationSelection.tsx`, `features/media/MediaAssetDialogs.tsx`,
`features/media/MediaCreateDialog.tsx`, `features/media/MediaGenerations.tsx`,
`features/media/RegenerateMediaButton.tsx`, `features/subconscious/SubconsciousInspector.tsx`,
`routes/CalendarView.tsx`, `routes/Chat.tsx`, `routes/CompactionSettings.tsx`, `routes/Connect.tsx`,
`routes/Desktop.tsx`, `routes/Diagnostics.tsx`, `routes/FilesView.tsx`, `routes/MediaLibrary.tsx`,
`routes/MemoryEditor.tsx`, `routes/MemoryRecallTester.tsx`, `routes/MemorySettings.tsx`,
`routes/MemoryView.tsx`, `routes/ModelTemplateSettings.tsx`, `routes/Overview.tsx`,
`routes/Playbooks.tsx`, `routes/Profile.tsx`, `routes/Runs.tsx`, `routes/SettingsView.tsx`,
`routes/Skills.tsx`, `routes/SongyaMemoryView.tsx`, `routes/SoulModulesEditor.tsx`,
`routes/SoundLibrarySettings.tsx`, `routes/SoundSequenceInput.tsx`, `routes/TodosView.tsx`,
`routes/memory-utils.ts`, `routes/schedule.ts`, `routes/todo-tag-colors.ts`

### G41 — Browser desktop client wrapper

**Target:** M6.3; M6.5. **Existing owner/boundary:** Browser Guacamole client; M5.8 server protocol.

Desktop dynamically loads the pinned local Guacamole artifact through a ?url asset import and script element. Keep keyboard/mouse/clipboard/resize/reconnect behavior; adapt this wrapper to the native UI.

**Directory:** `apps/clara-web/src/features/desktop/`. **Files (1):**

`guacamole.ts`

### G42 — Browser notification client and service worker

**Target:** M6.3; M6.5. **Existing owner/boundary:** Browser Firebase SDK; conversations/auth APIs.

NotificationSettings lazily loads browser.ts, which registers the worker and foreground handler. worker.ts is a separate Vite build entry and fetches live binding status before display. Browser Firebase remains required; server firebase-admin is already removed.

**Directory:** `apps/clara-web/src/notifications/`. **Files (3):**

`NotificationSettings.tsx`, `browser.ts`, `worker.ts`

### G43 — Retained third-party browser artifact

**Target:** M6.5. **Existing owner/boundary:** Independent Apache Guacamole JS client.

Pinned guacamole-1.6.0.min.js implements browser RDP interaction; retaining browser JavaScript does not retain a Node application host. Keep license/provenance and serve it as a browser asset.

**Directory:** `apps/clara-web/src/vendor/guacamole/`. **Files (1):**

`guacamole-1.6.0.min.js`

### G44 — Operational Node commands and their TS-only callers

**Target:** M7.2; M5.1; M5.3–M5.4. **Existing owner/boundary:** settings, conversations, identity, Songya/legacy memory.

These are operator/maintenance entries beyond index.ts: configure calendar/Songya settings, discover configured users, list/mark chat memory review, and trigger/read SOUL review. Replace needed commands with Go-owner/API entrypoints before Node retirement; do not remove their capabilities merely because startup does not import them.

**Directory:** `./`. **Files (7):**

`scripts/chat-memory-review.mjs`, `scripts/configure-calendar-sync.mjs`,
`scripts/configure-songya.mjs`, `scripts/configured-users.mjs`, `scripts/run-soul-update.mjs`,
`scripts/soul-reactions.mjs`, `src/lib/server/chat/memory-review.ts`

### G45 — Optional evaluation/trial launchers

**Target:** M7.5; M5.4. **Existing owner/boundary:** Go APIs/execution owners after rehosting.

eval-playbook is an authenticated validation client; eval-cooking and try-memory-organization use Vite ssrLoadModule to exercise real TS agent/memory paths on supplied settings/disposable data. Optional QA Node use can remain outside production, but these TS dependencies must be redirected or retired with their target; trials are not production workers.

**Directory:** `scripts/`. **Files (3):**

`eval-cooking.mjs`, `eval-playbook.mjs`, `try-memory-organization.mjs`

### G46 — Build, development and verification configuration

**Target:** M1.4; M6.6; M7.2; M7.4–M7.5. **Existing owner/boundary:** Build/test tooling, not production authority.

dev.mjs currently starts a backend Vite watcher, Node Core and frontend server; replace its application startup. copy-react-dist and backend Vite config retire with old entries. Type/lint/docs/coverage/Go-check/Vitest tooling may remain only for real browser/build/test roles; update source scanners/test harnesses as TS disappears.

**Directory:** `./`. **Files (11):**

`apps/clara-web/vite.config.ts`, `eslint.config.js`, `scripts/check-changed-coverage.ts`,
`scripts/check-go-filesystem.mjs`, `scripts/check-go.mjs`, `scripts/copy-react-dist.mjs`,
`scripts/dev.mjs`, `scripts/docs.mjs`, `vite.config.ts`, `vitest.config.ts`, `vitest.e2e.config.ts`

### G47 — Cooking application client

**Target:** M2.3. **Existing owner/boundary:** epicure.

Core holds a resident .bin/epicure child configured by data/cooking.json and dispatches cooking tool calls. All three model loading/search/ranking semantics are already Go; move transport/lifecycle and tool application context, not the models again.

**Directory:** `src/lib/server/cooking/`. **Files (1):**

`epicure.ts`

### G48 — Current web asset server

**Target:** M1.2; M6.6. **Existing owner/boundary:** Go host/static filesystem.

react-app serves built React assets and root static files with route fallback and notification-worker caching behavior. Preserve URLs while replacing the browser host; retire this Node file after native serving is complete.

**Directory:** `src/lib/server/web/`. **Files (1):**

`react-app.ts`

### G49 — Authentication/profile/mobile API modules

**Target:** M2.1; M5.7. **Existing owner/boundary:** auth, identity.

Login/status/logout, profile selection and paired-device grants/revocation retain HTTP cookies and selected-user semantics. Logout also calls native-push removal. Mobile host/tunnel lifecycle remains a separate M5.7 dependency.

**Directory:** `src/server/routes/api/`. **Files (13):**

`auth/login/route.ts`, `auth/logout/route.ts`, `auth/status/route.ts`,
`mobile/authenticate/route.ts`, `mobile/challenge/route.ts`, `mobile/devices/[id]/revoke/route.ts`,
`mobile/devices/route.ts`, `mobile/qr/route.ts`, `mobile/session/route.ts`,
`mobile/status/route.ts`, `users/active/route.ts`, `users/me/route.ts`, `users/route.ts`

### G50 — Settings/identity/instruction/workspace API modules

**Target:** M2.2; M3.1; M5.5–M5.6. **Existing owner/boundary:** settings, identity, instructions, workspace-files.

These handlers delegate to native-backed adapters. Device/preferences saves apply live audio, breathing, MCP and autonomy changes; model-template/compaction-model discovery depends on M3 model integration. Do not move only CRUD and lose those callbacks.

**Directory:** `src/server/routes/api/`. **Files (15):**

`agents/route.ts`, `files/content/route.ts`, `files/raw/route.ts`, `files/route.ts`,
`files/upload/route.ts`, `identity/restore/route.ts`, `identity/route.ts`,
`identity/versions/route.ts`, `settings/compaction/models/route.ts`, `settings/device/route.ts`,
`settings/model-templates/route.ts`, `settings/route.ts`, `settings/user-preferences/route.ts`,
`skills/[id]/route.ts`, `skills/route.ts`

### G51 — Agenda/event/TODO/automation API modules

**Target:** M2.3; M5.1. **Existing owner/boundary:** agenda, calendar, todos, automations.

Handlers expose native records and dates. Calendar sync invokes its single MCP supervisor; automation approve/deny/cancel integrates actual effects. Native event/outbox and rule decisions remain authoritative.

**Directory:** `src/server/routes/api/`. **Files (15):**

`automations/[id]/restore/route.ts`, `automations/[id]/route.ts`, `automations/[id]/runs/route.ts`,
`automations/route.ts`, `automations/runs/[id]/approve/route.ts`,
`automations/runs/[id]/cancel/route.ts`, `automations/runs/[id]/deny/route.ts`,
`automations/runs/route.ts`, `calendar/preview/route.ts`, `calendar/route.ts`,
`calendar/sync/route.ts`, `events/[id]/route.ts`, `events/route.ts`, `todos/[id]/route.ts`,
`todos/route.ts`

### G52 — Conversation/history/private inspection API modules

**Target:** M2.4; M3.2; M3.5; M3.7; M5.2. **Existing owner/boundary:** conversations, chat-context.

Session CRUD, message mutation/read/privacy/reactions and context/compaction expose native state with Core effects. Private inspector/control has explicit unlock/profile filtering and launch/cancel dependencies. chat-embeddings/index currently rejects indexing rather than providing historical embedding search.

**Directory:** `src/server/routes/api/`. **Files (19):**

`chat-embeddings/index/route.ts`, `messages/[id]/reaction/route.ts`,
`sessions/[id]/compact/route.ts`, `sessions/[id]/compaction/route.ts`,
`sessions/[id]/context-summaries/route.ts`, `sessions/[id]/context/route.ts`,
`sessions/[id]/messages/route.ts`, `sessions/[id]/privacy/route.ts`,
`sessions/[id]/reactions/route.ts`, `sessions/[id]/read/route.ts`, `sessions/[id]/route.ts`,
`sessions/[id]/unlock/route.ts`, `sessions/route.ts`, `subconscious/control/route.ts`,
`subconscious/sessions/[id]/context/route.ts`, `subconscious/sessions/[id]/jobs/[jobId]/route.ts`,
`subconscious/sessions/[id]/results/[resultId]/route.ts`, `subconscious/sessions/[id]/route.ts`,
`subconscious/sessions/route.ts`

### G53 — Chat request/queue/media application API modules

**Target:** M3.1; M3.5; M3.7; M2.5. **Existing owner/boundary:** conversations, llm-response, media, workspace-files.

chat/route launches persistent/ephemeral turns; steer and queue enter the execution owner. attachments and local-service media materialization use authenticated file/media adapters. Preserve cancellation, streaming and local caller trust.

**Directory:** `src/server/routes/api/chat/`. **Files (5):**

`attachments/route.ts`, `media/route.ts`, `queue/route.ts`, `route.ts`, `steer/route.ts`

### G54 — Media/asset/generation API modules

**Target:** M2.5; M4.4; M5.5. **Existing owner/boundary:** media, audio-transcription.

Reads/uploads/library and bulk deletion use media ownership; asset responses can carry private speech recipes/streams. Generation/regeneration invokes playbook-backed effects, not just CRUD. Adapter/provenance details belong to current API/UI parity.

**Directory:** `src/server/routes/api/`. **Files (7):**

`assets/[id]/route.ts`, `assets/route.ts`, `media-generations/[id]/route.ts`,
`media-generations/route.ts`, `media/[id]/regenerate/route.ts`, `media/[id]/route.ts`,
`media/route.ts`

### G55 — Notification registration/status API modules

**Target:** M2.6. **Existing owner/boundary:** conversations, auth.

Config/readiness and subscription POST/GET/DELETE delegate to native delivery and binding checks. Public method/status/cookie/user contracts remain unchanged when rehosted.

**Directory:** `src/server/routes/api/push/`. **Files (2):**

`config/route.ts`, `subscriptions/route.ts`

### G56 — Playbook and work-queue API modules

**Target:** M4.1; M4.5. **Existing owner/boundary:** playbook-runtime, conversations.

Folder definition/file metadata editing, validation, manual execution and queued admission enter the existing native store and Core execution callbacks. Keep one scheduler and authenticated run ownership.

**Directory:** `src/server/routes/api/`. **Files (8):**

`playbook-queue/route.ts`, `playbooks/[id]/files/[file]/route.ts`, `playbooks/[id]/files/route.ts`,
`playbooks/[id]/meta/route.ts`, `playbooks/[id]/route.ts`, `playbooks/[id]/run/route.ts`,
`playbooks/[id]/validate/route.ts`, `playbooks/route.ts`

### G57 — Audio/sounds/voice API modules

**Target:** M5.5; M5.6. **Existing owner/boundary:** audio-transcription/host, sounds, media.

Authentication and streams wrap native devices, meters, playback/capture/transcription and sound preparation. Voice focus updates chat/listener behavior; speech references and saved clips remain scoped.

**Directory:** `src/server/routes/api/audio/`. **Files (15):**

`breathing/route.ts`, `input-level/route.ts`, `inputs/route.ts`, `level/route.ts`,
`outputs/route.ts`, `playback/route.ts`, `record/route.ts`, `sounds/playback/[playbackId]/route.ts`,
`sounds/playback/route.ts`, `sounds/preview/route.ts`, `sounds/recording/route.ts`,
`sounds/route.ts`, `speech/[id]/route.ts`, `voice/focus/route.ts`, `voice/route.ts`

### G58 — Display/desktop API modules

**Target:** M5.7; M5.8. **Existing owner/boundary:** auth, native process/audio; external display/RDP.

Display status/config/gallery/open and desktop configuration complement WebSocket hosts; forwarding alone does not transfer their device/protocol lifetimes.

**Directory:** `src/server/routes/api/`. **Files (4):**

`desktop/route.ts`, `display/gallery/route.ts`, `display/open/route.ts`, `display/route.ts`

### G59 — Memory API modules and request helper

**Target:** M5.4. **Existing owner/boundary:** Songya / explicit legacy native memory.

Memory routes select Songya or explicitly configured legacy behavior; request.ts bridges store/settings context. Preserve editing, recall preview, reinforcement and configuration while honoring the later legacy product decision.

**Directory:** `src/server/routes/api/memory/`. **Files (8):**

`configuration/route.ts`, `dedup-store/route.ts`, `memories/[id]/reinforce/route.ts`,
`memories/[id]/route.ts`, `memories/route.ts`, `recall-preview/route.ts`, `request.ts`,
`stats/route.ts`

### G60 — Activity/run/tool/health/diagnostic API modules

**Target:** M3.3; M3.5; M5.9; M1.1. **Existing owner/boundary:** conversations, system-telemetry, native provider owners.

Run views/activity streams and tool discovery combine native records with live host state; health/diagnostics use configured providers. activity/test is an eagerly mounted real HTTP handler, not an excluded test file. Readiness and native hosting must preserve these interfaces.

**Directory:** `src/server/routes/api/`. **Files (9):**

`activity/stream/route.ts`, `activity/test/route.ts`, `diagnostics/route.ts`, `health/route.ts`,
`runs/[id]/route.ts`, `runs/route.ts`, `system/gpu-power/route.ts`, `system/metrics/route.ts`,
`tools/route.ts`
