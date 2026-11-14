# Clara documentation

Clara Core is a local personal assistant runtime: persistent chat, tools,
identity, semantic memory, events/todos, governed automations, remote web access,
and local audio/image services. A standalone server owns the runtime; React
and the Android web wrapper expose the same Core contracts.

Current guides follow the implementation. Product contracts describe requirements;
[historical records](history/README.md) preserve dated evidence and proposals.

For private emotional continuity, see [My presence](presence.md).

## Using these docs as Clara

Call `read_doc({"path":"playbooks.md"})` to create or modify a reusable pipeline,
[tools](tools.md) to discover a capability, [memory](memory.md) to remember or
revise facts, and [generation playbooks](generation-playbooks.md) to generate
household images/video. The feature guide supplies the exact call and follow-up;
`tools_list` describes the available groups; listing a group reveals its permitted schemas and source availability.

`list_docs({})` lists paths relative to `docs/`; `read_doc` takes one such `path`.
Use `read_tool_result` to continue a clipped document from its returned result
reference. Links to source code or package READMEs are reference material outside
this reader's scope; ordinary usage should be available in the linked feature
guide here. Read-only docs tools do not grant filesystem editing or permissions.

Storage, migration, provisioning, and deployment sections are operator references.
They are not prerequisites to every routine tool call. Product requirements and
historical acceptance records do not establish current availability. Read the
current feature guide and inspect the actual operation's result.

## Start here

- [Repository setup](../README.md).
- [Architecture](architecture.md) — runtime boundaries and source owners.
- [Go migration roadmap](go-migration-roadmap.md) — ordered TODOs, ownership handoffs, and release gates for the full application migration.
- [Thinking runtime handoff](go-thinking-runtime-handoff.md) — M5.2 native autonomy, follow-ups and private thoughts; qualification in progress.
- [SOUL runtime handoff](go-soul-runtime-handoff.md) — M5.3 daily/manual reviews, retained model/MAGI execution and publication recovery.
- [Songya integration handoff](go-songya-integration-handoff.md) — M5.4 native memory APIs, recall lifecycle, accepted-write recovery and verified release.
- [Speech and voice handoff](go-speech-voice-handoff.md) — M5.5 native audio application, retained transcripts and speech recovery; release pending.
- [Sounds and breathing handoff](go-sounds-breathing-handoff.md) — M5.6 native orchestration, catalog/archive recovery and current validation; release pending.
- [Phone and mobile handoff](go-phone-mobile-handoff.md) — M5.7 native display requests, safe gallery and authenticated tunnel lifecycle; release pending.
- [Terminal and desktop handoff](go-terminal-desktop-handoff.md) — M5.8 native PTY sessions, desktop handshake and connection ownership; release pending.
- [JavaScript execution handoff](go-javascript-handoff.md) — script inventory, native engine boundary and qualification status.
- [Playbook execution handoff](go-playbook-execution-handoff.md) — M4.1 ownership, callback migration and qualification status.
- [Bundled helper handoff](go-playbook-helpers-handoff.md) — M4.3 native preparation, customized copies and qualification status.
- [Generation orchestration handoff](go-generation-handoff.md) — M4.4 native providers, publication, reference cleanup and qualification status.
- [Playbook supervisor handoff](go-playbook-supervisor-handoff.md) — M4.5 queue, storage and retained physical execution ownership; work in progress.
- [Live run ownership handoff](go-live-runs-handoff.md) — native run state, activity, transports and qualification status.
- [Native tool registry handoff](go-tool-registry-handoff.md) — M3.3 ownership, caller integration and remaining physical adapters.
- [Saved tool results, checkpoints and recovery](go-result-recovery-handoff.md)
- [Coordinated chat cutover preparation](go-chat-cutover-handoff.md) — M3.8 native execution preparation and remaining integration/release work.
- [First Go host handoff](go-host-handoff.md) — current owners, proxy trust, process lifetimes, and the M1 cutover.
- [Remaining domain clients handoff](go-remaining-domains-handoff.md) — M5.9 ownership, recovery and validation status.
- [Native application lifecycle](go-lifecycle-handoff.md): service startup, codecs, safe drain and two-role supervision.
- [Browser policy and shared-code retirement](go-browser-policy-handoff.md)
- [Native UI integration](go-ui-integration-handoff.md)
- [Native API closure](go-api-closure-handoff.md)
- [Native operational entry points](go-operations-handoff.md)
- [Native bridge retirement](go-bridge-retirement-handoff.md)
- [Native production build and startup](go-production-build-handoff.md)
- [Native application coverage](go-native-coverage-handoff.md)
- [Application recovery and ownership audit](go-recovery-audit-handoff.md)
- [Go migration inventory](go-migration-inventory.md) — remaining TS/Node files, execution entries, native owners and milestone assignments.
- [Current test policy](development.md#test-isolation) — behavioral tests, controlled providers, and verification.
- [Development](development.md) — builds, checks, tests, and Android workflow.
- [Configuration](configuration.md) — settings, environment, defaults, and paths.
- [Device settings](device-settings.md) — file storage, recovery.
- [Storage](storage.md) — shared/user databases, assets, memory, and backups.
- [Phone display](phone-display.md) — chosen outward expression, media, speech and attention on the dedicated Linux phone.
- [Desktop access](desktop.md) — browser access to the existing GNOME desktop through RDP.
- [Interfaces](interfaces.md) — web navigation, Android, and shared clients.
- [Future UI direction](ui-direction.md) — self-contained HTML, inline styles, Alpine, and custom Web Components; design guidance for the future rewrite.
- [Users and authentication](users.md).
- [Authentication storage](authentication-storage.md).
- [Operations](operations.md) — systemd/toolbox layout and dated service verification.
- [GPU power control](gpu-power.md) — Normal 275 W and Turbo 350 W, host service and UI.
- [Documentation maintenance](documentation.md) — required updates and drift checks.
- [Future ideas](future-ideas.md) — exploratory directions for Clara as a friend and companion.

## Conversations and instructions

- [Context template](context.md) — editable instructions, overrides, placeholders and inspection.
- [Runtime messages](runtime-messages.md) — message roles, injected observations, resume cues and automatic role fallback.
- [Model chat templates](model-templates.md) — per-model Jinja overrides, validation and rendered-prompt preview.
- [Chat](chat.md) — transport, persistence, replay, steering, privacy, and rolling context.
- [Markdown chats](markdown-chats.md) — authoritative conversation files and recovery.
- [Clara reliability](clara-reliability.md) — simple actions, memory, continuity, tool audit and context measurements.
- [Recent context](recent-context.md) — whole-message token window, stable recalled memory and conversation notes.
- [Chat compaction](chat-compaction.md) — the previous message-summary policy and retained summary records.
- [Web live updates](web-live-updates.md) — shared transport, recovery, and connection ownership.
- [Chat queue](chat-queue.md) — durable composer ordering and recovery.
- [Agents](agents.md) — instruction overlays and delegated runs.
- [Skills](skills.md) — loading, editing, disabling, and reset.
- [Identity](identity.md) — SOUL/USER versions and daily evolution.
- [My SOUL modules](soul-modules.md) — module files, context compositions and editing.
- [Vocal sound library](sound-library.md) — whole-recording labels, sequence presets, previews, and native playback.
- [LLM strings](llm-strings.md) — model-facing text ownership.
- [Path expansion](path-expansion.md).
- [Scratchpad and conversation memory](scratchpad.md) — persistent working notes and exact tool calls.
- [Run logging](run-logging.md) — persisted runs, activity, and logger artifacts.

## Personal data and background work

- [Playbooks](playbooks.md) — authoring, editing, validating, and running Markdown and folder pipelines.
- [Generation playbooks](generation-playbooks.md) — image/video inputs, household entities, identity seeds, home references, and styles.
- [Playbook runtime storage](playbook-runtime-storage.md) — files, recovery.
- [Playbook queue](playbook-queue.md) — explicit playbook execution, durable queue, and checkpoint recovery.

- [Calendar sync](calendar-sync.md) — two-way Evolution sync, configuration and recovery.
- [Calendar engine](calendar-engine.md) — Go calculations, scheduling semantics, UI capabilities, and safeguards.
- [Events and todos](events-todos.md) — recurrence, dates, dependencies, and projection.
- [Event storage](event-storage.md) — per-event files, durable delivery, recovery.
- [Todo storage](todo-storage.md) — per-task files, recovery.
- [Automation storage](automation-storage.md) — per-user records, recovery.
- [Automations](automations.md) — rules, revisions, triggers, and runs.
- [Memory](memory.md) — Songya tools, ownership, automatic recall and durable writes.
- [Markdown memory engine](markdown-memory-engine.md) — Songya MCP, batched recall, configuration and automatic recall.
- [Notifications](notifications.md) — messages in the web UI.
- [Autonomy](autonomy.md) — durable self-directed and user-reminder conversations.
- [Inner voice](inner-voice.md) — private thought sessions, source-bound contributions and separate permissions.
- [Heartbeat](heartbeat.md) — process liveness.

## APIs and capabilities

- [API reference](api.md) and [generated HTTP routes](api-routes.md).
- [Tools](tools.md) and [generated tool catalog](tool-catalog.md).
- [Case lighting](lighting.md) — native LED control and reusable animations, transitions and loops.
- [Tool-job storage](tool-job-storage.md) — per-job files and recovery.
- [Tool jobs](tool-jobs.md) — completion, dependencies, resource ordering, and recovery.
- [Generate speech](qwen-tts.md) — examples, voice selection, expression controls, pauses and vocal sounds.
- [Single GPU media](single-gpu-media.md) — router queues, CUDA workers, deployment and recovery.
- [Qwen3-TTS runtime](qwen-tts-runtime.md) — installation, service operation and verification.
- [Voice](voice.md) — live ASR, speech, voices, wake handling, and service provisioning.
- [Subconscious inspector](subconscious-inspector.md) — read-only private thinking, execution and saved-request inspection.
- [Subconscious model](subconcious.md) — replaceable router model alias and playbook use.
- [Images](images.md) — Qwen generation/editing and owned attachments.
- [Videos](videos.md) — general video generation and Clara's visual animations.
- [Media library](media-library.md) — saved outputs, previews, rename, and deletion.
- [Media metadata](media-metadata.md): file sidecars, recovery.
- [Breathing](breathing.md) — generated audio, presets, and playback.
- [Cooking](cooking.md) — local Epicure vector models.
- [URL summarizer](../apps/url-summarizer/README.md) — Rust service, caching, HTML/PDF extraction.

## Android web wrapper

- [Build and release guide](../apps/clara-app/README.md).
- [Product contract](../apps/clara-app/PRODUCT.md).
- [Replacement and authentication](android-replacement.md).

- [Automation and calendar runtime handoff](go-automation-runtime-handoff.md) — M5.1 ownership and qualification in progress.

## Historical evidence and proposals

- [History index](history/README.md).
- [Architecture reset](architecture-reset.md) — retired task-model proposal.
- [Code review findings, May 8](codebase-review-findings-2026-05-08.md).
- [Date/time audit, May 12](date-time-format-audit-2026-05-12.md).

The generated inventories track code changes. Human guides still need review
when behavior, ownership, defaults, authority, or recovery changes.

- [Android web wrapper replacement](android-replacement.md)
