# Architecture Reset

This document defines the target architecture for the app as personal infrastructure.
It is not a description of every current implementation detail. It is the standard
future changes should move toward.

The app is not just a chat assistant. It is intended to help manage meaningful
parts of life: retirement planning, health, diet, research, memory, schedules, and
daily decisions. The architecture must therefore optimize for trust, provenance,
durable execution, auditability, reversibility, and clear ownership before it
optimizes for convenience.

## Core Principle

The LLM is not the system of record.

The model can reason, summarize, compare, draft, classify, and recommend. The
application owns facts, state, execution boundaries, provenance, retries, storage,
and audit history. Anything important must be represented in typed app state,
durable storage, or explicit files rather than living only in an LLM prompt,
transient stream, or implicit convention.

## Architectural Goals

- One source of truth for every concept.
- Durable execution for long-running work.
- Explicit provenance for important facts.
- Low-friction autonomy inside the scope the user intentionally gives the app.
- Deterministic services for fetching, parsing, storing, and mutating data.
- LLM steps that operate on known inputs and produce reviewable outputs.
- Clean separation between device-wide state and user-private state.
- Clean separation between product domains such as chat, automation, memory,
  finance, health, diet, research, and integrations.
- Deletable transitional code. Avoid compatibility shims that preserve old
  concepts after the app has moved on.

## Non-Goals

- Do not preserve old workflow, pipeline, or reusable-step-task APIs for
  backwards compatibility after their data has been migrated.
- Do not add more storage locations for an existing concept unless ownership is
  explicitly changed.
- Do not make the LLM responsible for deterministic data plumbing.
- Do not add constant approval prompts as a substitute for clear architecture.
- Do not add "temporary" architecture that cannot be deleted cleanly.
- Do not rewrite the app in another language as a substitute for cleaning up the
  architecture.

## Language And Runtime

The target shape is a TypeScript modular monolith.

Keep TypeScript and SvelteKit as the main application runtime. The current
problems are ownership, boundaries, and duplicated concepts, not the language
choice. Rewriting in Rust or Go would not make the concepts clearer by itself,
and would slow down iteration on a UI-heavy, LLM-heavy, markdown-heavy app.

Rust or Go can still be used later for narrow components when there is a concrete
reason:

- CPU-heavy local processing
- long-running daemons with strict resource requirements
- hardware integrations
- command-line tools where a static binary is useful
- services that need stronger isolation from the web app

Those components should be extracted only after the TypeScript module boundary is
clear. The first goal is a clean modular monolith, not a multi-language system.

## Source Of Truth

Each concept must have one owner. Other representations can exist only as caches,
views, or logs.

| Concept | Source of truth | Notes |
|---|---|---|
| Device settings | `~/.assistant/app.sqlite` | LLM endpoint, MCP config, memory backend, scheduler settings, shared integrations. |
| User preferences | `~/.assistant/users/<user-id>/settings.json` | UI preferences and user-specific behavior only. If these ever move to user SQLite, migrate them fully and update this row. |
| User identity | `~/.assistant/users/<user-id>/identity/` | Human-editable profile/context prose. |
| Chat sessions | User `.sessions.sqlite` | Messages, reactions, archived state, chat assets metadata. |
| Chat message assets | User `assets/` plus user DB metadata | File content lives on disk; metadata lives with chat. |
| Tasks | `data/tasks/<task-id>.md` and `~/.assistant/tasks/<task-id>.md` | Human-editable automation definitions. |
| Task runs | `~/.assistant/app.sqlite` | Manual and scheduled runs use the same durable model. |
| Task run logs | Filesystem log directory | Debug/audit artifact, not the primary run state. |
| Schedules and queue | `~/.assistant/app.sqlite` | Device-wide because one LLM/GPU runtime is shared. |
| URL/article cache | `~/.assistant/app.sqlite` | Global cache because article contents are not user-private. |
| Scratchpad artifacts | Filesystem | Durable task artifacts, referenced by path. |
| Long-term memories | Memory backend via `MemoryStore` | Currently Mem0 with Postgres/pgvector storage. |
| Memory provenance | App-owned memory metadata contract | Stored with memory records or app-side metadata; provider adapters must not invent incompatible provenance semantics. |
| Memory dedup policy | App code | Provider-independent deterministic policy. |
| Runtime activity stream | In memory | Live observability only; not a source of truth. |
| Browser sessions | In memory and browser process state | Live tool state only; must not be required for recovery. |
| Telegram bridge state | Shared integration storage | Device-level integration with per-sender routing. |

## Current Over-Engineering To Remove

These are the main sources of accidental complexity in the current codebase.

### Legacy Automation Names

The app previously had workflows, then pipelines, plus a separate reusable
step-level task registry. Those concepts created multiple places to understand a
single automation. The target model has one automation concept: task.

The reusable step-level task registry has been folded into self-contained task
Markdown and removed. Do not reintroduce it.

Task definition paths:

```text
data/tasks/<task-id>.md
~/.assistant/tasks/<task-id>.md
```

Do not keep workflow, pipeline, and task as parallel automation concepts. There
should be one top-level automation concept and one storage path.

### Multiple Run Models

Manual automation runs, scheduled work items, filesystem logs, in-memory SSE
registries, and per-user run history currently overlap.

There should be one durable app-level run model for automation. Filesystem logs
can remain as detailed artifacts, and in-memory streams can remain as live UI
transport, but neither should be the source of truth.

### Mixed Settings Ownership

Device settings and user preferences are currently too easy to merge and save as
one blob. Device settings should not be rewritten when a user saves personal
preferences.

### God Modules

Large modules that mix unrelated domains should be split. The biggest examples
are tool registration/implementation, automation execution, scheduling, chat
running, memory adapters, and large Svelte panels.

Splitting is valuable only when it creates ownership boundaries. Do not split
files mechanically if the same concepts remain tangled.

### Transitional Backends

Old backend paths should be deleted once the chosen backend is confirmed and data
is migrated. Compatibility layers should not become permanent architecture.

## Domain Boundaries

### Identity

Owns local users, active profile resolution, user paths, identity prose, and
profile-scoped preferences.

Identity must not own device-level LLM, scheduler, memory backend, or MCP config.

### Conversation

Owns chat sessions, messages, streaming responses, reactions, chat assets, agent
selection, and chat-specific run state.

Conversation may request memory context and tool execution, but it must not own
memory storage, tool implementations, or scheduler state.

### Automation

Owns tasks, schedules, queueing, durable runs, step state, retries, resume,
cancel, progress, and execution logs.

Automation must be device-wide. There is one local runtime, one GPU/LLM capacity
pool, and one scheduler. A task can run as a user for paths and profile context,
but the run itself is global device work.

### Knowledge

Owns long-term memory, memory deduplication, URL/article cache, summaries,
provenance, and retrieval.

Knowledge systems must distinguish:

- user-stated facts
- externally sourced facts
- model-inferred facts
- stale or superseded facts
- recommendations
- decisions

### Tools

Owns model-facing tool definitions and bridges from LLM calls to app services.

The tool registry should be thin. Tool implementations should live in domain
modules such as filesystem, browser, URL cache, memory, chat search, scratchpad,
task control, images, and notifications.

### Integrations

Owns external and local process boundaries: MCP servers, Telegram, browser
automation, local LLM endpoints, Obscura, system services, and hardware status.

Integrations are adapters. They should not own application concepts.

### Observability

Owns live activity, durable event logs, run status views, diagnostics, and
operator-facing debugging surfaces.

Activity streams are for live feedback. Durable run state and logs are for
recovery, audit, and postmortems.

## Module Layout

The app should remain one deployable SvelteKit application, organized as internal
modules with clear public boundaries.

Target server layout:

```text
src/lib/server/core/
  app-db/
  user-db.ts
  settings.ts
  settings-validation.ts
  users.ts
  paths.ts
  workspace.ts
  identity.ts
  overlay.ts
  agent-busy.ts
  timeout.ts

src/lib/server/instructions/
  agents.ts
  skills.ts
  frontmatter.ts

src/lib/server/chat/
  runner.ts
  run-state.ts
  execution.ts
  messages.ts
  search.ts
  assets.ts
  think-wrapper.ts
  memory-review.ts

src/lib/server/tasks/
  definitions.ts
  markdown.ts
  validation.ts
  runner.ts
  executor.ts
  execution-engine.ts
  step-control.ts
  step-output.ts
  substitute.ts
  extract-json.ts
  logs.ts
  live-run-streams.ts
  activity.ts

src/lib/server/llm/
  tool-loop.ts
  xml-tool-calls.ts
  post-run-hook.ts

src/lib/server/scheduling/
  scheduler.ts
  scheduler-policy.ts
  scheduler-state.ts
  scheduler-sync.ts
  queue.ts
  run-guard.ts
  observability.ts

src/lib/server/memory/
  store.ts
  factory.ts
  dedup.ts
  context.ts
  mem0.ts
  mem0/
    config.ts
    pgvector-inspector.ts
    runtime.ts
    types.ts
    utils.ts

src/lib/server/content/
  url-cache.ts
  summarizer.ts
  extractive-summarizer.ts
  url-summary.ts
  url-markdown.ts
  article-markdown.ts

src/lib/server/llm/
  xml-tool-calls.ts

src/lib/server/observability/
  activity.ts
  chat-run-history.ts
  runs-view.ts

src/lib/server/domains/
  finance/
  health/
  diet/
  research/

src/lib/server/tools/
  registry.ts
  filesystem.ts
  shell.ts
  scratchpad.ts
  content.ts
  browser.ts
  chat.ts
  contextual.ts
  images.ts
  research.ts
  notifications.ts
  types.ts

src/lib/server/integrations/
  llm.ts
  mcp.ts
  telegram.ts
  browser.ts
  shell.ts
  shell-exec.ts
  heartbeat.ts
```

These folders are not plugins and should not need a dynamic module loader. They
are ownership boundaries inside one app.

Module rules:

- Routes call module services.
- UI components call API routes or focused client stores, not server internals.
- Tools call domain services.
- Integrations adapt external systems; they do not own app concepts.
- Core owns paths, settings, app DB, user DB, bootstrap, and shared events.
- Modules should not import sideways through implementation details when a
  service API exists.
- When the same capability appears in integrations and tools, the integration
  module owns lifecycle and protocol details; the tool module owns the
  model-facing wrapper.
- Domain modules should emerge only when the app needs domain-specific semantics.
  They may use chat, tasks, memory, content, and integrations, but they should
  own finance, health, diet, research, or similar domain rules instead of hiding
  those rules in generic prompts or tool code.

## Task Model

The top-level automation concept is a task.

A task should be a self-contained markdown file. It should define its metadata,
schedule, inputs, and steps in one place.

The separate reusable step-level task concept has been retired and should not
come back.

Target storage:

```text
data/tasks/<task-id>.md
~/.assistant/tasks/<task-id>.md
```

Do not create additional task definition stores unless ownership explicitly
changes and the old store is removed.

Reusable behavior should usually be one of:

- a deterministic server service
- a script
- a tool
- a skill
- an agent instruction
- an inline task step copied intentionally into the task

Task steps may call reusable services, but a user should not need to manage a
separate registry just to understand or edit an automation.

## Durable Run Model

Manual and scheduled task runs must use the same run path. A manual start should
create a durable queued work item and a queued task run, not execute inside the
HTTP request that started it.

A durable task run should record:

- run id
- task id
- task revision hash or content hash
- run mode: manual, scheduled, queued
- triggering user, if any
- effective run-as user
- created, started, completed, and updated timestamps
- status: queued, running, waiting, succeeded, failed, cancelled, interrupted
- current step
- step state
- retry state
- input values
- output artifact references
- error summaries
- cancellation reason

Each step should record:

- step id
- step type
- status
- started and completed timestamps
- input artifact references
- output artifact references
- timeout
- retry count
- whether it required the LLM
- whether it waited for idle
- resume policy
- idempotency key, when the step mutates external or persistent state
- error summary

The executor may keep in-memory helpers for active streams, but the durable run
model must be enough to answer:

- What is running?
- What has finished?
- What failed?
- Where did it stop?
- Can it resume?
- What did it write?
- What did the model see?
- What did the model output?

## Reboot And Resume

Long-running work must assume power loss, reboots, app crashes, network failures,
rate limits, and LLM downtime.

On startup, the app must reconcile durable run state:

- queued work remains queued
- running work becomes interrupted unless a live owner can prove it still runs
- resumable work resumes from the last completed durable step
- non-resumable work waits for explicit user action
- duplicate runs of the same task are blocked unless explicitly allowed

No multi-hour manual run should be ephemeral.

Resume rules:

- A step can be skipped during resume only when its success, output artifact
  references, and side-effect summary were durably recorded.
- Read-only deterministic steps are resumable by default.
- Mutating steps must either be idempotent, use a durable idempotency key, or be
  marked non-resumable.
- File-writing steps should write to deterministic paths or use temp-file plus
  atomic rename so partial writes are detectable.
- Memory-writing steps should use deterministic deduplication or an idempotency
  key so a resumed run does not create duplicates.
- Steps that call external systems without an idempotency strategy must be marked
  interrupted on restart and wait for explicit user action.

## Autonomy Model

Autonomy should come from intentional scope, not constant prompts.

The user decides what belongs in the app. If a domain, integration, file,
credential, task, memory, or tool is intentionally added to the app, the app may
operate within that scope without asking for permission every few minutes.

The architecture should make autonomy safe by using:

- clear domain ownership
- explicit configuration
- deterministic services
- durable logs
- provenance
- reversible or inspectable state changes where practical
- visible active runs
- easy cancellation
- easy correction

The core model should not bake in fixed low-risk or high-risk categories. Those
judgments can emerge organically from chats, memories, domain-specific tools, and
the way the user chooses to configure the app.

## Scope Model

Scope is the boundary of what the app can naturally use without stopping for
constant confirmation.

Scope is defined by:

- enabled tasks
- configured integrations
- configured MCP servers
- available built-in tools
- configured credentials and local services
- workspace roots and path expansion rules
- user identity files
- memories and their provenance
- scratchpad and task artifacts

This is not a permission prompt system. It is a configuration and observability
model. If something is inside the configured app environment, the app may use it
as part of its normal work. If something should not be used, it should not be
configured, enabled, exposed as a tool, placed in the workspace, or stored as
usable app memory.

## Provenance Rules

Important facts need provenance metadata.

At minimum, records should be able to answer:

- Who or what provided this?
- When was it created?
- When was it last verified?
- Is it user-stated, externally sourced, model-inferred, or app-derived?
- What source URL, file, message, run, or tool call produced it?
- What confidence does the app have?
- What domain does it affect?
- Has it been superseded?

Memories without provenance can still be useful, but the app should understand
that they are weaker than sourced, timestamped, user-stated, or recently verified
records.

Memory provenance is an app contract, not a storage-provider feature. Mem0,
Postgres/pgvector, or any future backend may store the data, but application
code defines the provenance fields and how they are interpreted. Provider
adapters must preserve those fields rather than translating them into
backend-specific meanings that other modules cannot rely on.

## Settings Model

Settings must be split by ownership.

Device settings:

- LLM base URL and API key
- default model and embedding model
- MCP servers
- memory backend
- scheduler behavior
- URL cache behavior
- integration configuration

User settings:

- UI preferences
- default agent
- personal notification preferences
- chat behavior preferences
- memory context preferences that only affect that user

Saving user settings must not rewrite device settings.

## Data Model Direction

Use `app.sqlite` for shared device coordination and durable automation state.

Use per-user SQLite for private chat state.

Use files for human-editable definitions and artifacts.

Use Mem0 through the memory abstraction for long-term semantic memory, with
Postgres/pgvector as Mem0's storage engine.

Use in-memory state only for active streams, live browser sessions, temporary
buffers, and other data that is explicitly safe to lose.

## UI Direction

The primary product surface is chat.

Management surfaces such as tasks, memory, runs, tools, diagnostics, skills,
agents, and settings should support the chat and automation system. They should
not define the architecture.

The UI should expose:

- current agent/device busy state
- active and queued runs
- durable run history
- task progress and logs
- memory provenance and dedup state
- settings separated by device vs user

## Refactor Plan

### Phase 1: Ownership Map And Module Boundaries

- Add or update docs so every concept has a declared owner.
- Mark current duplicate sources of truth.
- Decide which current code is transitional and should be deleted.
- Create the target module folders when moving code, but avoid mechanical moves
  that do not improve ownership.

### Phase 2: Settings Split

- Move device-level settings out of per-user saves.
- Keep user preferences user-scoped.
- Make the UI reflect the ownership split.

### Phase 3: Durable Runs

- Create one app-level task run model.
- Route manual and scheduled runs through the same service.
- Persist step state and artifact references.
- Make reboot recovery explicit.

### Phase 4: Task Simplification

- Keep the top-level automation concept named task everywhere.
- Keep legacy reusable step-task definitions deleted.
- Delete legacy workflow and pipeline storage, APIs, UI labels, and validation
  names instead of keeping compatibility shims.
- Keep reusable deterministic logic as services, scripts, or tools.

### Phase 5: Tool And Service Boundaries

- Split large runtime modules by domain.
- Keep routes thin.
- Keep tool registry thin.
- Move business operations into services with clear storage ownership.

### Phase 6: Memory Cleanup

- Confirm the chosen memory backend.
- Add provenance metadata and clearer memory authority.

### Phase 7: UI Cleanup

- Split large panels into state stores, API clients, and focused components.
- Make run state, provenance, cancellation, correction, and diagnostics first-class.
- Keep chat as the primary surface.

## Simplest Reliable Path

The simplest reliable path is not a rewrite. It is a sequence of deletions and
ownership fixes:

1. Split device settings from user preferences.
2. Add the durable app-level task run model.
3. Make manual and scheduled automation use the same run path.
4. Keep legacy reusable step tasks folded and deleted.
5. Finish the task naming cleanup across code, docs, APIs, and storage paths.
6. Delete legacy workflow and pipeline APIs, UI labels, storage paths, and
   validation names.
7. Split the tool registry into domain tool modules.
8. Split oversized UI panels only after the underlying concepts are simplified.

## Decision Rules

Before adding a feature or migration, answer these questions:

1. Which domain owns this?
2. What is the source of truth?
3. Is the state device-wide or user-private?
4. Is it durable or ephemeral?
5. Can it survive reboot?
6. Can it be audited?
7. Can it be reversed or corrected?
8. Is this within the scope the user intentionally gave the app?
9. Does the LLM need to do this, or should deterministic code do it?
10. What old code becomes deletable after this change?

If those questions cannot be answered clearly, do not implement the change yet.
