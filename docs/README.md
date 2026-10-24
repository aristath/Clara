# Clara documentation

Clara Core is a local personal assistant runtime: persistent chat, tools,
identity, semantic memory, events/todos, governed automations, phone integration,
and local audio/image services. A standalone server owns the runtime; React
and the native Android companion expose the same Core contracts.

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
- [Development](development.md) — builds, checks, tests, and Android workflow.
- [Configuration](configuration.md) — settings, environment, defaults, and paths.
- [Shared status](status.md) — status file, recovery, and offline migration.
- [Device settings](device-settings.md) — file storage, recovery, and offline migration.
- [Storage](storage.md) — shared/user databases, assets, memory, and backups.
- [Desktop access](desktop.md) — browser access to the existing GNOME desktop through RDP.
- [Interfaces](interfaces.md) — web navigation, Android, and shared clients.
- [Users and authentication](users.md).
- [Authentication storage and migration](authentication-storage.md).
- [Operations](operations.md) — systemd/toolbox layout and dated service verification.
- [Documentation maintenance](documentation.md) — required updates and drift checks.
- [Future ideas](future-ideas.md) — exploratory directions for Clara as a friend and companion.

## Conversations and instructions

- [Context template](context.md) — editable instructions, overrides, placeholders and inspection.
- [Runtime messages](runtime-messages.md) — message roles, injected observations, resume cues and automatic role fallback.
- [Model chat templates](model-templates.md) — per-model Jinja overrides, validation and rendered-prompt preview.
- [Chat](chat.md) — transport, persistence, replay, steering, privacy, and rolling context.
- [Markdown chats](markdown-chats.md) — authoritative conversation files and recovery.
- [Chat compaction](chat-compaction.md) — per-message compact context, original retrieval, and local model provisioning.
- [Web live updates](web-live-updates.md) — shared transport, recovery, and connection ownership.
- [Chat queue](chat-queue.md) — durable composer ordering and recovery.
- [Agents](agents.md) — instruction overlays and delegated runs.
- [Skills](skills.md) — loading, editing, disabling, and reset.
- [Identity](identity.md) — SOUL/USER versions and daily evolution.
- [My SOUL modules](soul-modules.md) — module files, context compositions, editing and exact migration.
- [Inline shortcodes](shortcodes.md) — Clara-owned JSON recipes, defaults, recovery, and receipts.
- [Vocal sound library](sound-library.md) — whole-recording labels, sequence presets, previews, and inline SFX.
- [LLM strings](llm-strings.md) — model-facing text ownership.
- [Path expansion](path-expansion.md).
- [Scratchpad and conversation memory](scratchpad.md) — persistent working notes and exact tool calls.
- [Run logging](run-logging.md) — persisted runs, activity, and logger artifacts.

## Personal data and background work

- [Playbooks](playbooks.md) — authoring, editing, validating, and running Markdown and folder pipelines.
- [Generation playbooks](generation-playbooks.md) — image/video inputs, household entities, identity seeds, home references, and styles.
- [Playbook runtime storage](playbook-runtime-storage.md) — files, recovery, migration and rollback.
- [Playbook queue](playbook-queue.md) — explicit playbook execution, durable queue, and checkpoint recovery.

- [Events and todos](events-todos.md) — recurrence, dates, dependencies, and projection.
- [Outgoing notification storage](notification-storage.md) — per-user delivery queues, acknowledgments, recovery, and migration.
- [Event storage](event-storage.md) — per-event files, durable delivery, recovery, and offline migration.
- [Todo storage](todo-storage.md) — per-task files, recovery, and offline migration.
- [Phone contact storage and migration](phone-contact-storage.md) — address books, people, imports and recovery.
- [Automation storage and migration](automation-storage.md) — per-user records, recovery and cutover.
- [Automations](automations.md) — rules, revisions, triggers, runs, and phone grants.
- [Memory](memory.md) — unified records, taxonomy, retrieval, editing, and transcript evidence.
- [Markdown memory engine](markdown-memory-engine.md) — independent Go engine, indexes, maintenance, and taxonomy-aware retrieval.
- [User-history memories](user-history.md) — unified capture, standalone memories and original testimony.
- [Notifications](notifications.md) — durable delivery and phone awareness.
- [Autonomy](autonomy.md) — durable self-directed and user-reminder conversations.
- [Inner voice](inner-voice.md) — private thought sessions, source-bound contributions and separate permissions.
- [Heartbeat](heartbeat.md) — process liveness.

## APIs and capabilities

- [API reference](api.md) and [generated HTTP routes](api-routes.md).
- [Tools](tools.md) and [generated tool catalog](tool-catalog.md).
- [Case lighting](lighting.md) — native LED control and reusable animations, transitions and loops.
- [Tool-job storage](tool-job-storage.md) — per-job files, recovery, migration, and rollback.
- [Tool jobs](tool-jobs.md) — wait/async policy, dependencies, recovery, and completion.
- [Pipe](pipe.md), [generated operations](pipe-methods.md), and [wire spec](../packages/clara-pipe/SPEC.md).
- [Generate speech](qwen-tts.md) — examples, voice selection, expression controls, pauses and vocal sounds.
- [Single GPU media](single-gpu-media.md) — router queues, CUDA workers, deployment and recovery.
- [Qwen3-TTS runtime](qwen-tts-runtime.md) — installation, service operation and verification.
- [Voice](voice.md) — live ASR, speech, voices, wake handling, and service provisioning.
- [Subconscious inspector](subconscious-inspector.md) — read-only private thinking, execution and saved-request inspection.
- [Subconscious model](subconcious.md) — replaceable router model alias and playbook use.
- [Images](images.md) — Qwen generation/editing and owned attachments.
- [Comic strips](comic-strips.md) — durable story generation and JSON manifests.
- [Videos](videos.md) — general video generation and Clara's visual animations.
- [Media library](media-library.md) — saved outputs, previews, rename, and deletion.
- [Media metadata](media-metadata.md): file sidecars, recovery, and explicit migration/cutover.
- [Breathing](breathing.md) — generated audio, presets, and playback.
- [Himalaya](himalaya.md) — focused email operations, folders and Gmail tags.
- [Cooking](cooking.md) — local Epicure vector models.
- [URL summarizer](../apps/url-summarizer/README.md) — Rust service, caching, HTML/PDF extraction.

## Android companion

- [Build and release guide](../apps/clara-app/README.md).
- [Product contract](../apps/clara-app/PRODUCT.md) and [complete goals](android-goals.md).
- [Access and permissions](android-access.md).
- [Assistant presence](android-assistant.md).
- [Attachments](android-attachments.md), [capture/OCR](android-capture.md),
  [selected phone folders](android-phone-folders.md), and [destinations](android-destinations.md).
- [Voice notes](android-voice-notes.md), [meeting recordings](android-meeting-recording.md),
  and [screen recording](android-screen-recording.md).
- [Notifications](android-notifications.md) and [communication/calling](android-communication.md).
- [Contacts](android-contacts.md) and [calendar linkage](android-calendar-linkage.md).
- [Phone context](android-phone-context.md) and [Health Connect](android-health-connect.md).
- [Device actions](android-device-actions.md), [clock actions](android-clock-actions.md),
  and [accessibility operation](android-device-control.md).
- [Phone automations](android-automations.md) and [phone data architecture](android-phone-data-architecture.md).

## Historical evidence and proposals

- [History index](history/README.md).
- [Architecture reset](architecture-reset.md) — retired task-model proposal.
- [Android goals traceability](android-goals-traceability.md) — August acceptance ledger and physical-phone procedure.
- [Code review findings, May 8](codebase-review-findings-2026-05-08.md).
- [Date/time audit, May 12](date-time-format-audit-2026-05-12.md).
- [One-time rename/deploy plan](clara-rename-deploy.md).

The generated inventories track code changes. Human guides still need review
when behavior, ownership, defaults, authority, or recovery changes.

- [Android web wrapper replacement](android-replacement.md)
