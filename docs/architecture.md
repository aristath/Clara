# Architecture

Base context wording and ordering use the [context template](context.md), with a shared optional `@/CONTEXT.md` override.
Clara Core has a [Go application host](../packages/core) and one temporary private
Node service/device host. Go owns the public listener, connection lifecycle and authentication/profile
application boundary. Go also owns settings, identity, instructions, workspace files, scratchpad and
presence application APIs, together with events, todos, calendar projections and
cooking tool policy. One embedded agenda composition serves their remaining
Node callers. Go owns tool execution, host-wide resource leases, live run state,
activity and transcript transports. Go also executes JavaScript playbooks and their
modules. Bundled generation preparation, reference planning and identity selection
also run in Go. Core owns playbook admission and queue supervision. A retained
Go execution process owns the canonical playbook writer, JavaScript VMs, model
transports, subprocesses and MCP leases until publication is acknowledged. Node
retains the finite background/device capabilities scheduled for M5. Clients share the same contracts. Inference and auxiliary
services keep their separate process lifecycles.

## Runtime entry points

- [Go entry](../packages/core/cmd/core/main.go) starts the public HTTP/stream/WebSocket host.
  Its [legacy handler](../packages/core/proxy.go) preserves the Node interface and
  authenticates peer locality independently of application service/profile auth.
- [Go authentication](../packages/core/auth.go) owns cookies, service/profile
  selection, public authentication APIs and HTTP/WebSocket admission. It restores
  opaque observations before admitting public work after restart.
- [Native terminal hosting](../packages/core/terminal.go) routes authenticated
  terminal sessions to the retained Go executor in the toolbox. It reuses native
  PTY admission, acknowledgement flow control and process-identity cleanup.
  [Native desktop hosting](../packages/core/domains/desktop.go) owns the complete
  Guacamole handshake and TCP/WebSocket lifecycle directly in Core. Both preserve
  expected-user guards and mobile expiry/revocation without the legacy Node host.
- [src/server/index.ts](../src/server/index.ts) listens on private
  `~/.clara/legacy-core.sock`. It consumes Go's trusted context and remains the
  host for unmigrated background/device capabilities. Native execution requests
  never fall back to another physical implementation.
  Go owns public chat launch, foreground and isolated model requests, queue
  dispatch and generic agents through its existing live-run and job owners.
  The [M3.8 handoff](go-chat-cutover-handoff.md) records qualification and release status.
  [Go tool execution](../packages/conversations/job_executor.go) owns tool admission,
  dispatch, resource leases, supervision, cancellation and canonical settlement.
- [shutdown.ts](../src/server/shutdown.ts) handles SIGINT/SIGTERM and waits for
  accepted playbooks to drain before applying a 25-second connection-cleanup budget.
- [runtime.ts](../src/server/runtime.ts) owns legacy binding, body limits, admission shutdown,
  and closure of persistent connections. Its private callback listener remains
  available until service cleanup has settled accepted work.
- [startup.ts](../src/server/startup.ts) starts tool jobs, the chat queue,
  remaining service/device adapters. It also owns their
  shutdown: timers and admission stop first, inference/jobs/audio drain or cancel,
  then the MCP pool closes. Go owns the mobile listener and its shutdown. Integrations do not install
  process exit handlers. An active automation evaluation finishes its durable outcome
  before its native dispatcher stops; later outbox entries remain pending. Go Core
  owns automation subscriptions/supervision and calendar MCP synchronization through
  [native services](go-automation-runtime-handoff.md). Native audio cleanup waits
  for its playback/capture children and releases physical ownership after reaping them.
- [app.ts](../src/server/app.ts) applies authentication/user context, mounts exported
  HTTP handlers, and retains application execution behind the private Unix socket. The public Go host serves the native UI.

`npm start` and `npm run server:start` use the same [launcher](../scripts/run.mjs)
for Core, retained native execution and private Node, recovering each child independently. Production uses
[clara.service](../systemd/clara.service) for the native Go process and
[clara-execution.service](../systemd/clara-execution.service) for its retained
execution lifetime, and [clara-legacy-core.service](../systemd/clara-legacy-core.service)
for Node inside the toolbox. A Go-only restart detaches tool observers and reattaches the replacement
to retained physical calls, preserving accepted work and its resource ownership. Full application
releases coordinate all three units. See [operations](operations.md) and the
[host handoff](go-host-handoff.md).
Go starts before legacy and remains available until legacy finishes draining.

## Modules and ownership

- [legacy core adapters](../src/lib/server/core): paths, file facades, settings, authentication, profiles,
  profile-owned file identities, and agent busy state.
  [Go identity](../packages/identity) owns SOUL/USER revision rules and delegates
  filesystem operations to the shared [storage package](../packages/storage).
- [Go conversations](../packages/conversations): one embedded storage and policy owner
  for sessions, messages, queues, read state, privacy, search and durable recovery.
  [Native live runs](../packages/conversations/live_runs.go) owns registration,
  batching, steering and run subscriptions through the same conversation writer.
  [Chat execution](../src/lib/server/chat) retains orchestration and physical model
  handles; its state and storage callers use the Go owners.
- [subconscious inspection](../src/lib/server/subconscious): authenticated read-only views
  of private sessions. Go conversations selects stored data and owns unlock grants; the execution host
  supplies transient request metadata; Go Core composes stored and live projections.
- [tools](../src/lib/server/tools): model schemas and wrappers around domain services.
- [instructions](../src/lib/server/instructions): Node callers of the Go application.
  [Go instructions](../packages/instructions) owns agents, skills, frontmatter,
  editing, overlays and discovery caching; Go Core renders application prompts.
- [llm](../src/lib/server/llm): model-facing strings, provider tool loops, repeat/rate-limit guards.
- [integrations](../src/lib/server/integrations): remaining LLM/MCP, shell and image adapters.
  [Go MCP client](../packages/mcp-client) owns MCP sessions, transport I/O,
  discovery, connection leases and reconnection. Core supplies configuration,
  localized tool presentation, caller cancellation and media publication.
- [Go audio application](../packages/core/domains/audio_http.go) owns authenticated
  device, recording, replay and meter APIs, speech policy, focus and voice-command
  submission. The retained execution process embeds the [audio host](../packages/audio-transcription/host),
  sharing physical playback/capture, native streams and accepted receipts across
  Core replacement. PCM does not pass through Node. Native
  [sound orchestration](../packages/core/domains/physical_sounds.go) owns default
  and temporary breathing, settings, response sequencing and foreground transitions.
  [Sound APIs](../packages/core/domains/sounds.go) and archived media use the existing
  sounds, media and storage owners. Native phone requests share this same retained
  execution lifetime and direct audio path.
- [Go system telemetry](../packages/system-telemetry) owns host measurements,
  sample caching and GPU-power socket requests inside Go Core. Go owns the
  authenticated metrics response and activity sampling boundary; the retained
  execution host supplies the current activity fact.
- [events](../src/lib/server/events) and [todos](../src/lib/server/todos): shared
  stores, recurrence, dependencies, and ordering. The [Go todos package](../packages/todos)
  owns task rules, file persistence, queries and automation outbox receipts.
- [automations](../packages/automations): user-store rules, triggers, durable
  runs, decisions, scheduling, and event dispatch.
- [autonomy runtime](../packages/core/domains/thinking_runtime.go): native scheduling into durable internal chat sessions.
- [memory](../packages/core/domains/memory.go): native Songya catalogue queries,
  retained MCP writes and [HTTP APIs](../packages/core/domains/memory_http.go).
  Go owns recall warming, its lifecycle and context inspection; Node does not
  start or stop recall. Songya remains the independent memory authority.
- [SOUL runtime](../packages/core/domains/soul_runtime.go): Go owns daily scheduling,
  manual commands, retained model/MAGI execution, cancellation and activity.
  Conversations selects and acknowledges the original reaction cohort; identity
  prepares proposals and publishes reviewed revisions through its canonical owner.
  Full quiescence drains accepted reviews; Core replacement preserves their
  continuations with the existing execution host.
- [Native mobile access](../packages/core/mobile.go) owns the existing tunnel's loopback
  listener, HTTP/WebSocket forwarding, trusted headers and active-connection
  expiry/revocation. It shares [Core auth](../packages/core/auth.go) for pairing,
  device proof, session handoff and cookies.
- [Native phone display](../packages/core/domains/display_http.go) owns authenticated
  controls, safe gallery selection and current public conversation links. The
  retained native executor sends media/cues and direct PCM speech, preserving
  accepted results across Core replacement. See [the handoff](go-phone-mobile-handoff.md).
- [Go workspace files](../packages/workspace-files): the shared Files workspace and
  scratchpad owner, linked directly into Go Core. Remaining [Node file consumers](../src/lib/server/files)
  request authorized inspection and byte streams through the private owner socket.
- [observability](../src/lib/server/observability): native activity/run-view facades and logs.
  Go Core owns heartbeat, telemetry startup, GPU-power routes and diagnostic assembly.
  The native executor supplies MCP/audio/activity facts and shares one weather
  cache per MCP generation. Playbook diagnostics read the existing native owner.
- [cooking](../src/lib/server/cooking): the local Epicure engine.
- [media](../packages/media): Go asset storage, metadata, catalogue queries and deletion
  planning, shared codec publication, reference discovery and HTTP streaming in
  Go Core. Generation recipes, provider orchestration, output publication,
  reference discovery and cleanup timers run in Go. Node retains precise physical
  process/cleanup outcomes, the playbook queue supervisor, speech and preset
  editing/playback until their later handoffs. Go owns playbook execution and
  JavaScript evaluation.

Routes validate HTTP input and delegate to services. Tools wrap those services;
they do not create separate storage ownership. In-memory state supports active
runs, leases, and streams; durable messages and decisions remain in their stores.

## Chat execution

The web composer saves messages through `/api/chat/queue` before execution.
The [native queue](../packages/core/domains/chat_queue.go) persists receipts per user
and runs messages serially within a session. Direct `/api/chat` also supports
persistent and ephemeral runs. See [chat queue](chat-queue.md).

[runner.ts](../src/lib/server/chat/runner.ts) is the facade;
[The native response package](../packages/llm-response/README.md) owns model
routing, request construction, streaming chat/agent loops, steering, cancellation
and recovery. [Native chat execution](../packages/core/domains/chat_execution.go)
owns foreground model lifetimes, tool continuations, busy state and publication.
The TS execution facade only awaits that owner. [Native context preparation](../packages/core/domains/chat_context.go)
connects scoped model/tool facts and the existing MCP lease to Go Core's context owner. Core gathers dynamic
values, renders [editable context templates](context.md), reads canonical history
and working memory, selects source-bound Songya recollections and materializes
retained attachments through the same native media owner. Chats, continuations,
previews and tool/playbook calls share native rendering and selection;
structured conversation projection and tool schemas remain outside Markdown.
[Native tool exposure](../packages/core/domains/chat_exposure.go) presents discovery
and opens operational schema groups. Execution uses its exact selected binding.
Native playbook model loops reuse the Go response, context and tool owners.
Go owns [saved results, attachments, checkpoints and result recovery](go-result-recovery-handoff.md).
Remaining TS callers pass data to those owners; failure continuations and queued
input share the native admission and execution owner. Go also owns title requests,
compaction and recall preparation, including their scheduling and guarded publication.

The Go conversation package owns durable chat-run transitions, assistant
content publication and live run state. [run-state.ts](../src/lib/server/chat/run-state.ts)
carries native observations for remaining application listeners.
[Go live transports](../packages/core/domains/live_http.go) produce HTTP NDJSON
and activity SSE; [the native WebSocket](../packages/core/domains/live_socket.go)
multiplexes chat, activity, playbook and audio-meter observations.
Disconnecting a client detaches its stream;
explicit cancellation stops the run. [Per-message compaction](chat-compaction.md)
keeps ten recent transcript messages full and substitutes derived older entries
before rolling context applies the token budget. Every original message stays
in the conversation file. See [chat](chat.md).

## Clients and shared contracts

- [apps/clara-ui](../apps/clara-ui): native Go pages, Alpine controllers and shared browser modules.
- [apps/clara-app](../apps/clara-app): a Kotlin shell for the server-hosted web UI.
- [packages/clara-shared](../packages/clara-shared): TypeScript content, client,
  stream, settings, formatting, and permission contracts.

The web shell's bottom bar samples `/api/system/metrics` every two seconds. It shows
compact coloured text for each discrete GPU's VRAM/load, integrated GPU
memory/load, and host CPU/RAM, plus GPU, CPU and RAM temperatures where available. The authenticated endpoint coalesces concurrent
requests and caches samples for 1.5 seconds; missing readings remain `null`.
On the configured RTX 3090 host, the GPU group also includes a Turbo toggle and
the actual applied power limit. Normal is 275 W and Turbo is 350 W; switching
does not reload the model. A root-owned host service accepts only those two
settings over a restricted Unix socket. It starts in Normal mode after boot;
Turbo is not persisted. See [GPU power control](gpu-power.md) for host setup.
The 🧠 beside CPU load is coloured and gently pulses while Clara has an admitted
subconscious inference request, including prompt processing, private reflection,
self-directed time and foreground context compaction. It is muted when idle and
reports unavailable on a failed refresh. It exposes only aggregate activity, never
private thought text or session identifiers, and respects reduced-motion settings.
CPU usage measures aggregate core-time deltas; RAM usage excludes Linux's
`MemAvailable` (including reclaimable caches). NVIDIA counters come from `nvidia-smi`,
AMD counters from DRM sysfs, and Intel VRAM from Level Zero Sysman through the
standard-library Python helper. When Intel device activity is unsupported, the helper
samples deduplicated readable DRM clients from `/proc/*/fdinfo`; the tooltip identifies
that process scope, which can exclude processes owned by other users. AMD APUs with
at most 1 GiB of reserved VRAM show their reserved plus shared GTT memory pool.
The runtime needs access to host `/sys` and `/proc`, `nvidia-smi` for NVIDIA, and
Python 3 plus the Level Zero loader/runtime for Intel. Polling and subprocesses have
timeouts; failed refreshes preserve each reading's last value with a stale marker
until a valid sample arrives. Linux hwmon supplies CPU package/core and DIMM
temperatures (the hottest valid sensor in each category); GPU temperatures come
from NVIDIA core telemetry or the device's DRM hwmon edge/core sensor. See [operations](operations.md#intel-gpu-telemetry).

Android uses the existing Cloudflare origin for the actual website and its APIs. Browser access remains bound to the paired device. See [Android authentication](android-replacement.md).

## Auxiliary services

The [Rust URL summarizer](../apps/url-summarizer/README.md) owns fetching,
extraction, summaries, and its `content.sqlite` cache. The retained Go executor sends `read_url` requests and retains responses across Core loss.
The inference service owns chat models; Songya’s configured embedding and retrieval service
serves semantic memory retrieval. Chat search reads Markdown directly. Images/TTS share a B60 gateway; CPU ASR has
independent admission. Breathing generation is CPU-only. See [images](images.md),
[voice](voice.md) and [breathing](breathing.md).

[Storage](storage.md) is the current persistence map. Older proposals and audits
are indexed separately as history, not current runtime specifications.

## Playbook pipelines

`packages/playbook-runtime` owns definitions, execution coordination, queue state,
checkpoints and run records. Its `javascript` package evaluates editable scripts
and helper modules. Go Core owns the callbacks; the existing physical-call host
retains each VM process across Core replacement so script-local state and raw
filesystem effects are not replayed. `src/lib/server/playbooks/` retains the queue
supervisor and data/transport adapters.
Playbooks and their run history use server-owned `playbook-runtime/` files and the
Playbooks permission profile. They are distinct
from user-owned automation rules and the tool-job/worker runtime; playbooks have
no cron or freshness scheduler. See [playbooks](playbooks.md) and the
[playbook queue](playbook-queue.md).

Automatic memory recall crosses Songya's HTTP `/api/recall` boundary. Clara sends
selected messages and owners and consumes the policy-filtered results; it does
not generate vectors or apply per-role counts/thresholds. Songya owns retrieval
settings and graph expansion; its own Chat uses the same engine automatically.
The CLI remains available for browsing/configuration and the MCP for deliberate
memory operations.
