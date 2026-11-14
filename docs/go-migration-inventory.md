# Remaining TypeScript and Node inventory

Current M6.4 handoff: [browser policy and shared-code retirement](go-browser-policy-handoff.md).
The historical browser/shared file list below is superseded by JavaScript in
`apps/clara-ui` and its `src/browser` directory. The former shared npm workspace
and shipped first-party application TS/TSX are retired. Go owns domain defaults,
normalization, permission/exposure decisions, model rules and canonical sound
save confirmation. Passive declarations and TypeScript test/operator/native
clients retain only their current tooling roles; M7 tracks their remaining work.

Completed M6.5 integration is recorded in the
[native UI boundary and verification map](go-ui-integration-handoff.md), including
browser workers, third-party browser libraries and Android platform handoffs.
Its verified release is recorded in the roadmap.

The completed M7.1 [API ownership and caller map](go-api-closure-handoff.md) audits the
current native boundary, including authenticated live/terminal/desktop upgrades.
Its verified release and cleanup are recorded in the roadmap.

The completed M7.2 [operational entry-point map](go-operations-handoff.md) records native
maintenance/configuration commands, development supervision and the remaining
build/test-only Node roles. Release status stays in the roadmap.

The completed M7.3 [bridge retirement map](go-bridge-retirement-handoff.md) records
current test/operator consumers, removal of legacy transport and policy, and the
verified release and cleanup. M7.5–M7.8 retain their separate scope.

The completed M7.4 [production build/startup handoff](go-production-build-handoff.md)
separates native artifact building from browser tooling, classifies dependencies,
and updates committed boot builds without changing native application ownership.
Native race/vet/filesystem, current unit/browser and focused build/update checks
pass. Release `70557ee8a` is merged, pushed, deployed and verified; owned task
artifacts are removed. Node remains browser/build/test tooling, with independent
services retaining their own runtimes.

The completed M7.5 [native coverage handoff](go-native-coverage-handoff.md)
maps current behavioral checks and removes Node-capable fixture environments
from the ordinary application path. Browser/provider tooling retains its actual
role; publication-fault injection remains narrowly scoped. Current native/browser
checks and actual launcher acceptance pass. Release `b87564fe9` is integrated,
pushed, deployed and verified; task artifacts are removed. Original observations,
accepted outcomes, customizations and independent services are preserved.

The completed M7.6 [application recovery audit](go-recovery-audit-handoff.md)
traces every owner boundary, including the current image app. Existing checkpoints,
validation and deletion intents handle the identified source/publication gaps;
local image paths retain their playbook contract and redundant helper validation
is removed. Current thin-client tests replace retired image-resolver assertions.
Release `ef4dc6b69` is integrated, pushed, deployed and verified; task artifacts
are removed. The handoff records validation and preservation evidence.

## M5.10 runtime ownership update

The native lifecycle work removes the Node application entry, startup/shutdown
host, private listener and last 15 TS API route modules. Public queue/steering,
folder playbook editing, subconscious inspection and the retired embeddings
endpoint now dispatch directly in Go; the generated [API inventory](api-routes.md)
is authoritative for current methods and owners.

Core starts and recovers native service owners, handles identity initialization
and media processing, and coordinates full drain. The retained Go executor keeps
physical handles and accepted outcomes. `.bin/core --run` supervises both roles;
production uses two corresponding units. There is no Node application listener,
provider callback, timer, stream or native-worker supervisor. The
[lifecycle handoff](go-lifecycle-handoff.md) records review and release status.

M7.3 removes the remaining TS domain/execution facades, worker bridges and their obsolete callers. Retained TS sources are controlled provider/native CLI fixtures, browser checks, independent Songya integration and passive tooling codecs. Node asset building and automated tests remain deliberate tooling roles. M7.3 validation and release status is tracked in its handoff and the roadmap. The dated source
inventories below describe their named baselines, not a second current runtime.

This is the M0.2 source inventory for [the Go migration roadmap](go-migration-roadmap.md).
It assigns existing responsibilities; it does not add a runtime, remove a capability,
or complete the later ownership/fixture/implementation milestones.

## Native UI retirement update

The React workspace and its entry points were removed in `97d008e8`. The native
UI is integrated in the public Go application through
[its handler](../apps/clara-ui/handler.go). Browser modules, templates and checks
live under `apps/clara-ui`; the separate prototype Core and frontend servers are
retired. Existing conversation links redirect to native pages.

The census and old paths below are the historical M0.2 baseline, not retained
application code or instructions to restore a second UI. Framework-independent
browser helpers now belong to the native UI as ordinary JavaScript. The browser integration is complete; remaining operational handoffs are tracked
by M7.

## Tool registry migration update

The M3.3 implementation moves tool definitions, policy, callbacks and result
shaping into Go Core; [the tool handoff](go-tool-registry-handoff.md) records
caller ownership and the finite remaining physical adapters. Integration and
release status remain tracked in the roadmap. The path census below stays the
dated M0.2 baseline, including subsequently removed tool modules.

## Baseline and coverage

Baseline: `6c51c7c824b4e72d920668d438e5e0d297f114e1` (merged image adapter details,
bulk deletion and selection-race fix). The counts describe that revision. The responsibility lists below also record the subsequent user-approved legacy-memory retirement.
Unmerged UI work is outside the shipped main census.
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
[native route inventory](api-routes.md), Vite `?url` assets, generated worker source,
`ssrLoadModule`, folder playbook execution and operator CLIs. Those paths were traced
separately below. This is a dated inventory, not a new migration registry or generator.

## Execution entries beyond ordinary imports

These entry points determine what must move; their file membership is listed in
the groups below. A child already running Go does not make its Node caller native.

| Entry / source evidence                                                                                                                        | Remaining responsibility and target                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/index.ts` → `runtime.ts`, `app.ts`, `startup.ts`, `app-websockets.ts`                                                              | HTTP, profile/auth context, readiness, upgrades and drain: **M1.1–M1.4**. `app.ts` eagerly imports **117** API route modules, including `activity/test/route.ts`. Route groups G49–G60 map the later handler handoffs.                                                                                                                                                                   |
| `src/server/startup.ts` start/stop lists                                                                                                       | Push, tool jobs, media cleanup, chat queue/compaction, recall, voice/breathing, activity/MCP, autonomy, inner voice, follow-ups, automations, calendar sync, SOUL, playbook queue/cleanup and mobile access. Transfer each with its domain (**M2.6, M3.4–M3.7, M4.5, M5.1–M5.7**); **M1.4** must not start them twice.                                                                   |
| `src/lib/server/core/go-engine.ts`; `scripts/go-{engine,store}-worker.mjs`                                                                     | Inline Node supervisor source creates a worker; Node `worker_threads`/Atomics and FIFO or ID-framed pipes bridge native owners (**M5.10/M7.3**). There are **16** `createGoQuery` call sites: audio; chat context/conversation/media; core agenda/auth/identity/settings; workspace files; instructions; MCP/sounds; lighting; LLM response; telemetry; playbook runtime files.          |
| `events/engine.ts`, `cooking/epicure.ts`, `memory/songya.ts` under `src/lib/server/`                                                           | Separate `.bin/calendar`, `.bin/epicure` and `.bin/songya-query` child lifetimes/protocols (**M2.3, M5.4**). Cooking reads `data/cooking.json`; it is not another model implementation task.                                                                                                                                                                                             |
| `src/lib/server/llm/native-request.ts`, `integrations/process-runtime.ts`, `chat/{media-engine,media-processing}.ts`, `audio/speech-stream.ts` | Additional private model request, media stream/processing/cleanup, process invoke/cleanup and audio speech/media pipes are **not** covered merely by counting worker bridges (**M3.1, M4.4, M5.5, M5.8**).                                                                                                                                                                               |
| `src/lib/server/playbooks/orchestrator-runner.ts`; bundled G25 scripts                                                                         | Reads the selected `playbook.js`, creates file-relative `require`, and runs an async wrapper with Node `vm`. Injected helpers include `prompt`, `run`, `tool`, `magi`, `playbook`/`runPlaybook`, `toolResult`, `finish`, `imageSource`/`renderImage` and `videoSource`/`renderVideo`; Node globals/module/filesystem behavior and cancellation remain real dependencies (**M4.2–M4.3**). |
| `src/lib/server/integrations/{imagegen,image-recipes}.ts`, `src/lib/server/tools/images.ts`, G25 helpers                                       | Configured helper paths select Python, shell or `process.execPath`; saved recipe pipelines can execute copied `.mjs` files. Replace Node helper dependencies and orchestration, preserve accepted provider outputs (**M4.3–M4.4**). Python image workers are external.                                                                                                                   |
| `scripts/{configure-songya,configure-calendar-sync,configured-users,soul-reactions,run-soul-update}.mjs`                                       | Operational entries outside the server graph: config edits, user discovery, reaction count/list/mark and SOUL execution. Some import TS directly; `run-soul-update` bundles TS with Vite then dynamically imports the temporary bundle (**M7.2, M5.1, M5.3–M5.4**).                                                                                                                      |
| `scripts/{eval-cooking,eval-playbook}.mjs`                                                                                                     | Optional QA clients. The first loads real application TS through Vite `ssrLoadModule`; the second uses the validation HTTP API and TS runtime config. Rewire needed harnesses to native owners/APIs; retaining optional Node QA must not retain obsolete application TS (**M7.5**).                                                                                                      |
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
   approach from actual bundled/custom behavior; M5.4 carries the user-approved legacy-memory retirement. M0.3 supplies the first host's detailed ownership/cutover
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
`src/lib/server/automations/test-support.ts`,
`src/lib/server/chat/file-test-support.ts`,
`src/lib/server/chat/mutation-predecessor-comparison.ts`,
`src/lib/server/chat/run-predecessor-comparison.ts`,
`src/lib/server/chat/tool-policy-predecessor-comparison.ts`,
`src/lib/server/core/app-store/test-support.ts`,
`src/lib/server/core/settings-query.test-support.ts`, `src/lib/server/lighting/test-sdk.ts`,
`src/lib/server/llm/http-test-support.ts`, `src/lib/server/presence/test-fixtures.ts`,
`src/lib/server/todos/test-support.ts`, `src/lib/server/tools/jobs/test-support.ts`,
`src/lib/server/tools/workflows/test-support.ts`, `src/server/test-model-server.ts`,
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

**Directory:** `src/`. **Files (13):**

`lib/server/core/shutdown.ts`, `lib/server/http-kit.ts`, `lib/server/http.ts`,
`server/app.ts`, `server/body-limit.ts`, `server/cookies.ts`,
`server/index.ts`, `server/local-service-request.ts`, `server/route-adapter.ts`,
`server/runtime.ts`, `server/shutdown.ts`, `server/startup.ts`

### G04 — Live, terminal and desktop hosts

**Target:** M1.3; M3.5; M5.8. **Existing owner/boundary:** conversations, process-runtime; external RDP/Guacamole.

Go Core owns live replay/subscriptions/acks and desktop configuration, Guacamole
handshakes and connection lifetimes. Terminal authentication and upgrade routing
are native; the retained native executor runs its PTY bridge in the existing
toolbox environment using process-runtime admission, flow control and cleanup.
The TS socket hosts, desktop configuration/protocol modules and shared upgrade
router are removed. See [the M5.8 handoff](go-terminal-desktop-handoff.md).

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

Presence history uses identity. Go assembles room context and the retained native executor retrieves weather through the existing MCP pool, with one coalesced cache per connection generation. The independent weather provider is unchanged; the listed TS weather path is retired by M5.9.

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

M5.1 release update (`06e73ee9`, 2026-11-10): automation application APIs, activity subscriptions,
runtime supervision and calendar MCP synchronization now have native Core owners.
The replaced `src/lib/server/automations/`, automation tool adapter and automation
HTTP modules are removed in the verified runtime. See the
[handoff](go-automation-runtime-handoff.md) for current scope and qualification;
M5.1 is integrated and released. The baseline file lists below remain historical
inventory, not a claim that those paths still execute.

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

Go owns model routing, foreground model lifetimes, context preparation, tool-agent
loops, stream interpretation, steering, continuation, publication and recovery.
Remaining TS callers carry data; physical adapters and playbook loops remain at
their M4/M5 boundaries. The direct cooking evaluation also uses the native agent loop.
M5.2 removes the baseline `core/agent-busy.ts` tracker and supplies native
work/history observations directly; remaining adapters do not own a second busy map.

**Directory:** `src/lib/server/`. **Files (22):**

`chat/advanced-tools.ts`, `chat/assistant-content.ts`, `chat/turn-host.ts`,
`chat/continuation.ts`, `chat/execution.ts`, `chat/model-request.ts`,
`chat/request-budget.ts`, `chat/runner.ts`, `chat/start-conversation.ts`,
`chat/tool-exposure.ts`, `core/agent-busy.ts`, `integrations/llm.ts`,
`integrations/subconcious-activity.ts`, `integrations/subconcious.ts`,
`llm/loop-protected-chat.ts`, `llm/model-routing.ts`, `llm/native-request.ts`,
`llm/repetition-guard.ts`, `llm/response-engine.ts`, `llm/strings.ts`, `llm/tool-calls.ts`,
`llm/tool-loop.ts`

### G15 — Context, recollection and media materialization

**Target:** M3.2. **Existing owner/boundary:** chat-context, conversations, llm-response.

Go prepares chat context and resolves authorized media through the existing native
owners. Budgets, selection, projection and compaction decisions share those owners.
Remaining system-context adapters support current playbook/tool callers. Preserve
Unicode word boundaries, templates, settings/metadata and actual image/video/embedding I/O.

**Directory:** `src/lib/server/chat/`. **Files (10):**

`context-budget.ts`, `context-engine.ts`, `context-preview.ts`, `context-snapshot.ts`,
`context-template.ts`, `related-memories.ts`,
`rolling-context.ts`, `system-context.ts`, `video-frames.ts`, `working-memory.ts`

### G16 — Queue dispatch, compaction and titles

**Target:** M3.7. **Existing owner/boundary:** conversations, chat-context.

Go owns durable queue admission/dispatch, compaction, title requests and recall
preparation, including scheduling, model invocation and source-bound publication.
The remaining TS facades submit requests and carry native observations for current
application listeners.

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

registry/contextual expose builtin and contextual tools, apply schemas/permissions/argument paths and invoke domain integrations. images/videos/playbooks enter M4, speech/display/devices M5; those effects are dependencies, not duplicated Go algorithms. Long-term memory tools are supplied by Songya MCP.

**Directory:** `src/lib/server/tools/`. **Files (41):**

`argument-normalization.ts`, `argument-paths.ts`, `automations.ts`, `autonomy.ts`, `chat-files.ts`,
`chat.ts`, `content.ts`, `contextual.ts`, `cooking.ts`, `display.ts`, `docs.ts`, `events.ts`,
`execution-policy.ts`, `filesystem.ts`, `follow-up.ts`, `images.ts`, `inner-voice.ts`,
`isolated-agent.ts`, `jobs.ts`, `lighting.ts`, `loops.ts`, `media.ts`,
`notifications.ts`, `output-limit.ts`, `permissions.ts`, `playbooks.ts`, `presence.ts`,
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

Go Core owns uploads, library/asset APIs, filtering, projections, authenticated byte/range streaming, reference discovery and shared codec publication. Remaining TS adapters call that same owner; standalone media/telemetry workers and duplicate HTTP handlers are retired. TS retains actual generation/regeneration, live execution leases, speech, preset editing/playback, physical backend cleanup and its timer until M3-M5. Pending playbook facts come from their existing owner. Accepted cleanup settles through the existing intent without redispatching confirmed effects. Include merged adapter details and bulk deletion; current image/video orchestration still depends on playbooks.

**Directory:** `src/lib/server/`. **Files (15):**

`chat/assets.ts`, `chat/media-catalog.ts`, `chat/media-deletion.ts`, `chat/media-engine.ts`,
`chat/media-generation.ts`, `chat/media-library.ts`, `chat/media-processing.ts`,
`chat/media-records.ts`, `chat/media-references.ts`, `chat/media-regeneration.ts`,
`chat/media-response.ts`, `integrations/image-recipes.ts`, `integrations/imagegen.ts`,
`integrations/video-config.ts`, `integrations/videogen.ts`

### G22 — Native notification application boundary

**Target:** M2.6; M5.10. **Existing owner/boundary:** conversations native delivery, auth, storage.

Go Core owns publication, subscription policy, HTTP/cookies/logout, supervision, FCM OAuth/sending and settlement. The remaining TS producers publish live activity and announce execution-host readiness/drain. Opaque conversation checkpoints retain directory/file/auth observations and accepted outcomes across Go replacement.

**Directory:** `src/lib/server/notifications/`. **Files (3):**

`constants.ts`, `lifecycle.ts`, `system-channel.ts`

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

Four playbook.js entries and five .mjs helpers are read or invoked by folder recipes, not normal TS imports. File helpers perform filesystem, argv/stdin/output and provider orchestration; image helpers invoke the Python backend. Rehost actual Node dependencies while preserving editable workflows, saved outputs and user overrides.

**Directory:** `data/playbooks/`. **Files (9):**

`generate-clara-image/files.mjs`, `generate-clara-image/krea2.mjs`,
`generate-clara-image/playbook.js`, `generate-clara-video/files.mjs`,
`generate-clara-video/playbook.js`, `generation-references/files.mjs`,
`generation-references/playbook.js`, `identity-seeds/files.mjs`, `identity-seeds/playbook.js`

### G26 — Autonomy, follow-ups and inner voice

**Target:** M5.2. **Existing owner/boundary:** conversations.

M5.2 is complete at deployed revision `61f233fd`. Go Core
composes the native timers, profile/busy observations, ordinary retained
model/chat execution and completion directly. The TS timer/coordinator paths
below are removed; useful native-contract adapters are explicitly test-only.
See [ownership, checks and release proof](go-thinking-runtime-handoff.md).

Baseline inventory: startup/control tools schedule self-directed work, select scoped internal sessions, launch models/chat and retain live busy/fairness/cancellation state. Native schedule/topic/contribution policy is already reused. Preserve private-run isolation and source observations.

**Baseline directory:** `src/lib/server/`. **Original files (12):**

`autonomy/cycle-work.ts`, `autonomy/schedule.ts`, `autonomy/scheduler.ts`, `autonomy/service.ts`,
`autonomy/sessions.ts`, `autonomy/topics.ts`, `chat/follow-up-store.ts`, `chat/follow-ups.ts`,
`inner-voice/instructions.ts`, `inner-voice/playbook-policy.ts`, `inner-voice/service.ts`,
`inner-voice/store.ts`

### G27 — SOUL maintenance application host

**Target:** M5.3. **Existing owner/boundary:** identity, conversations.

The native [SOUL runtime](../packages/core/domains/soul_runtime.go) now owns
scheduling, model/MAGI execution, reaction review and identity publication around
existing identity and conversation decisions. `.bin/clara-soul` supplies manual
update/count/list/mark through the same running owner. The TS coordinators and
Node maintenance scripts are removed; release verification remains tracked in M5.3.

### G28 — Songya memory

**Target:** M5.4; M3.2. **Existing owner/boundary:** Songya Go binaries and chat-context.

Songya is the only long-term memory engine. Core invokes `.bin/songya-query` for
catalogue browsing and uses HTTP `/api/recall` for retrieval and MCP for writes. Query/record embeddings belong to
Songya. The user explicitly retired the legacy engine; its code, selector, workers
and build dependency are removed. Existing data is not migrated or deleted.

The former `src/lib/server/memory/{context,songya}.ts` adapters are removed.
`packages/core/domains/{memory,memory_http,chat_warm,context_recall}.go` own
clients, public routes, recall lifecycle and source-bound context. Native
finalization wakes the existing owner directly; Node cannot start or stop recall.

### G29 — Audio, voice focus and speech application wiring

**Target:** M5.5. Native implementation candidate; integration/release pending.
See the [speech and voice handoff](go-speech-voice-handoff.md).

Go Core now owns speech/recognition policy, authenticated audio APIs, focus and
listener reconciliation, voice-command submission, recipes and clip/reference
publication. Its retained native execution process embeds audio-transcription/host
for physical resources, ASR/TTS, PCM/Opus streams, meters and accepted outcomes.
Node audio orchestration, worker supervision and PCM pipes are removed.

M5.7 removed the last unused `audio/engine.ts` and `integrations/tts.ts` adapters.
M5.6 removed `integrations/audio-output.ts` and
`integrations/audio-playback-events.ts`; playback coordination stays native.

### G30 — Sounds, breathing and lighting application choices

**Target:** M5.6. **Existing owner/boundary:** sounds, lighting, audio-transcription/host.

M5.6 moved sound HTTP, settings, default/temporary breathing,
foreground coordination, expiry and response waits into Core/native execution.
The existing media owner handles archived WAV inventory, labels and deletion.
The TS sound/breathing integrations and routes, playback notice and sounds CLI
are removed. Lighting already has one native application/SDK owner.
Integrated, deployed and verified at `f0f02147`; see the
[ownership and validation record](go-sounds-breathing-handoff.md).

### G31 — Phone access, display and media forwarding

**Target:** M2.1; M5.7. **Existing owner/boundary:** auth, media, audio-transcription; external display host.

Go Core now owns the existing tunnel's loopback listener, HTTP/WebSocket proxy,
trusted headers, origin and Host admission, active-stream revocation/expiry and
startup/shutdown recovery. It composes the same native auth owner as pairing,
grants, device records and session handoff; no second credential store exists.

Native display HTTP and tools share preparation and the existing media owner.
The retained native executor owns authenticated phone requests, accepted results,
media streams, direct PCM speech and fixed local conversation-browser launches.
The replaced `display/`, mobile lifecycle/proxy/access/device facades and display
route modules are removed. Remaining files under `src/lib/server/mobile/` are
current auth test fixtures only. See [the handoff](go-phone-mobile-handoff.md).

### G32 — MCP and shell/process integration

**Target:** M3.3; M3.4; M5.8. **Existing owner/boundary:** mcp-client, process-runtime.

Native MCP owns transports/discovery/leases; native process owns actual shell/direct commands and PTYs. Core retains selected bindings, localized tool exposure, settings/cancellation, host-wide admission and result/media delivery. Private request/cleanup children and configured external MCP processes must remain accounted for.

**Directory:** `src/lib/server/integrations/`. **Files (6):**

`mcp-engine.ts`, `mcp-pool.ts`, `mcp.ts`, `process-runtime.ts`, `shell-exec.ts`, `shell.ts`

### G33 — Telemetry, diagnostics and URL summarizer clients

**Target:** M5.9. **Existing owner/boundary:** system-telemetry; independent Rust URL summarizer.

Go Core owns sampler startup, heartbeat, busy-state projection and authenticated system/diagnostic routes. Retained native execution owns URL-summarizer HTTP requests and accepted responses; the independent service retains content fetching, extraction and summarization. The four historical TS clients below are removed by M5.9.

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

**Directory:** `apps/clara-web/src/`. **Files (30):**

`features/automations/AutomationRulesPanel.tsx`, `features/media/GenerationReferences.tsx`,
`features/media/GenerationSelection.tsx`, `features/media/MediaAssetDialogs.tsx`,
`features/media/MediaCreateDialog.tsx`, `features/media/MediaGenerations.tsx`,
`features/media/RegenerateMediaButton.tsx`, `features/subconscious/SubconsciousInspector.tsx`,
`routes/CalendarView.tsx`, `routes/Chat.tsx`, `routes/CompactionSettings.tsx`, `routes/Connect.tsx`,
`routes/Desktop.tsx`, `routes/Diagnostics.tsx`, `routes/FilesView.tsx`, `routes/MediaLibrary.tsx`,
`routes/MemorySettings.tsx`,
`routes/ModelTemplateSettings.tsx`, `routes/Overview.tsx`,
`routes/Playbooks.tsx`, `routes/Profile.tsx`, `routes/Runs.tsx`, `routes/SettingsView.tsx`,
`routes/Skills.tsx`, `routes/SoulModulesEditor.tsx`,
`routes/SoundLibrarySettings.tsx`, `routes/SoundSequenceInput.tsx`, `routes/TodosView.tsx`,
`routes/schedule.ts`, `routes/todo-tag-colors.ts`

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

**Target:** M7.2; M5.1; M5.3–M5.4. **Existing owner/boundary:** settings, conversations, identity, Songya memory.

The remaining Node operator command is `scripts/configured-users.mjs`.
Calendar/Songya configuration now uses `.bin/clara-configure`; SOUL update and
reaction count/list/mark use `.bin/clara-soul`, calling the same running Go owner.
The replaced Node commands and their TS-only SOUL callers are removed. Preserve
these capabilities when removing the remaining application Node dependency.

### G45 — Optional evaluation/trial launchers

**Target:** M7.5; M5.4. **Existing owner/boundary:** Go APIs/execution owners after rehosting.

eval-playbook is an authenticated validation client; eval-cooking uses Vite ssrLoadModule to exercise real TS agent paths on supplied settings/disposable data. Optional QA Node use can remain outside production, but these TS dependencies must be redirected or retired with their target; trials are not production workers.

**Directory:** `scripts/`. **Files (2):**

`eval-cooking.mjs`, `eval-playbook.mjs`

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

Go owns login/status/logout, profile selection, paired-device proof, grants,
revocation, cookies and selected-user semantics in `packages/core/auth*.go`.
Logout also calls native-push removal. `packages/core/mobile.go` owns the tunnel
listener and reads its actual state for status and QR responses. The former TS
route modules are removed; temporary test adapters call the same auth owner.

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

The M5.5 candidate moves device, meter, playback, capture, speech replay and
voice/focus APIs into `packages/core/domains/audio_http.go` and its native voice
handlers. Authentication, original chat targets and recording/recipe publication
remain with their native owners. See [current API paths](api-routes.md#audio)
and the [speech and voice handoff](go-speech-voice-handoff.md).

Remaining M5.6 handlers in `src/server/routes/api/audio/`:
`breathing/route.ts`, `sounds/playback/[playbackId]/route.ts`,
`sounds/playback/route.ts`, `sounds/preview/route.ts`, `sounds/recording/route.ts`
and `sounds/route.ts`.

### G58 — Display/desktop API modules

**Target:** M5.7; M5.8. **Existing owner/boundary:** auth, native process/audio; external display/RDP.

Display status, gallery, attention and opening linked chats are native in
`packages/core/domains/display_http.go`; the TS display routes are removed.
Desktop availability and its Guacamole WebSocket are native in
`packages/core/domains/desktop.go`; the TS desktop route is removed. Core routes
terminal sessions to the native execution host without Node.

### G59 — Songya memory API modules

**Target:** M5.4. **Existing owner/boundary:** Songya.

Memory routes use Songya for browsing, enrichment, recall preview, stats and
configuration. The retired deduplication and reinforcement routes are removed.

The four former `src/server/routes/api/memory/` modules and session context
wrapper are replaced by `packages/core/domains/memory_http.go`. Existing URLs,
authentication, profile context and unlocked-session requirements are retained.

### G60 — Activity/run/tool/health/diagnostic API modules

**Target:** M3.3; M3.5; M5.9; M1.1. **Existing owner/boundary:** conversations, system-telemetry, native provider owners.

Run views/activity streams and tool discovery combine native records with live host state; health/diagnostics use configured providers. activity/test, system/gpu-power and tools now dispatch directly in Go; their legacy handlers are removed by M5.9. Readiness and native hosting preserve these interfaces.

**Directory:** `src/server/routes/api/`. **Files (9):**

`activity/stream/route.ts`, `activity/test/route.ts`, `diagnostics/route.ts`, `health/route.ts`,
`runs/[id]/route.ts`, `runs/route.ts`, `system/gpu-power/route.ts`, `system/metrics/route.ts`,
`tools/route.ts`

## M2.3 integrated owner transfer

The historical census above remains pinned to its named predecessor. M2.3's
release `bc90fe6e` moves event/todo CRUD, calendar entry/preview HTTP and event/todo/cooking
tool application policy into `packages/core/domains`. Go Core embeds the existing
`packages/agenda` composition and directly shares Epicure's immutable models.
Eight legacy event/todo/calendar route modules and the Node calendar/Epicure
supervisors and their unused command hosts are removed. The runtime release is
merged, pushed, built and verified on production.

Remaining `core/agenda-engine.ts`, store handles, outboxes and calendar entry/date
clients carry requests to the same private Core owner. Tool schemas remain in
the M3 registry; Node wake subscribers, provider synchronization, automation
physical callbacks and retained callback outcomes remain until M5. Automation
todo creation reconciles its existing run metadata in Go. No second agenda writer,
new ledger or persisted format is introduced. Unused agenda and Epicure command
hosts are removed. The manual cooking evaluation calls the running native owner;
only disposable bridge/browser fixtures build a separate test-only todo command.

Original directory and known-record observations use the existing opaque domain
handoff state. Initial private preparation returns observations before executing
the requested operation; lost preparation replies do not execute a mutation.
Public requests mirror observations before publication. Mixed-runtime fault
qualification, all four review loops, committed UI integration, normal gates and
exact-revision deployment are complete; the [handoff](go-host-handoff.md#m23-agenda-and-cooking-owner-qualification)
records their evidence and the remaining M3/M5 execution boundary.

Test policy: historical parity and migration qualification suites have been removed. Current testing requirements are in [development](development.md#test-isolation) and [AGENTS.md](../AGENTS.md).

M7.3 implementation update: the unused, broken `eval-cooking.mjs` QA entry is retired.
`eval-playbook.mjs` retains its validation-only HTTP role and reads runtime JSON
directly. Native/browser fixture coverage transfers and the remaining adapter
audit are tracked in [the bridge handoff](go-bridge-retirement-handoff.md).
