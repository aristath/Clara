# Architecture

The app is intentionally split around runtime responsibilities rather than around UI screens.

## Runtime Boundaries

```text
Svelte UI
  -> src/routes/api/*              thin HTTP and SSE handlers
  -> src/lib/server/chat/runner.ts chat API facade
  -> src/lib/server/chat/sessions.ts chat session/message/reaction persistence
  -> src/lib/server/chat/run-state.ts chat streaming and persistence
  -> src/lib/server/chat/execution.ts chat run orchestration
  -> src/lib/server/chat/context.ts chat model/tool/system-prompt context
  -> src/lib/server/chat/assistant-turn.ts one streamed assistant turn
  -> src/lib/server/chat/tool-execution.ts chat tool execution
  -> src/lib/server/chat/compaction.ts context-size compaction protocol
  -> src/lib/server/instructions/ agents, skills, and instruction Markdown loading
  -> src/lib/server/tasks/executor.ts task definition execution
  -> src/lib/server/autonomy/service.ts Clara's idle autonomous loop
  -> src/lib/server/observability/activity.ts liveness heartbeat and activity stream
  -> src/lib/server/core/agent-busy.ts central agent busy/idle state
  -> src/lib/server/scheduling/scheduler.ts cron, stale checks, queue pump
  -> src/lib/server/core/app-db/   device-wide SQLite state
  -> src/lib/server/core/user-db.ts active user chat/run SQLite state
```

API routes should stay small. They validate request shape, choose status codes, and delegate to server modules. Long-lived execution state does not belong in route files.

## Chat Flow

`src/routes/api/chat/+server.ts` handles GET/POST/DELETE for chat run streams and cancellation. It imports the chat API facade from `src/lib/server/chat/runner.ts`. Chat session, message, and reaction persistence lives in `src/lib/server/chat/sessions.ts`; session API routes validate HTTP input and delegate there instead of owning SQL statements. Run creation, streaming, and persistence throttling live in `src/lib/server/chat/run-state.ts`. `src/lib/server/chat/execution.ts` is the run orchestrator: it owns agent-busy bookkeeping, cancellation, loop limits, final persistence, and scheduler wake-up.

The chat runtime internals are split by responsibility:

- `context.ts` builds settings, agent, memory, identity, tool, MCP, and system-prompt context for a run.
- `assistant-turn.ts` performs one streamed LLM request, emits LLM activity, wraps reasoning tags, and recovers XML-style tool calls from local models.
- `tool-execution.ts` expands workspace paths, calls built-in or MCP tools, and emits tool activity.
- `compaction.ts` owns the context-size compaction estimate and stream sentinel protocol.

Chat runs write assistant text into the active user's `.sessions.sqlite` while streaming. When a chat finishes or is cancelled, the runner wakes the scheduler so idle task work does not wait for the next timer tick.

Chat context has two memory surfaces. Semantic memory search results are injected as `# Relevant Memory`. Short-term working memory inside the configured rolling time window is also injected separately as `# Working Memory` so Clara can see time-relevant facts without treating them as deterministic commands.

## Instructions

`src/lib/server/instructions/` owns model instruction resources: agent Markdown from `data/agents` plus skill Markdown from `data/skills` and `~/.assistant/skills`. Chat and task execution both resolve agents through this module instead of owning separate prompt-resource loading paths.

## Task Flow

`src/lib/server/tasks/definitions.ts` loads definitions from these places:

- Core task Markdown in `data/tasks`
- User task Markdown in `~/.assistant/tasks`

Core definitions win when ids collide and cannot be edited or deleted through the UI. User task definitions are validated before save.

`src/lib/server/tasks/executor.ts` maps task definitions onto the execution engine. `src/lib/server/tasks/execution-engine.ts` applies template substitution, enforces step timeouts, waits for agent-idle before LLM-backed steps, emits SSE events, and writes run logs. On resumed durable runs, the execution engine receives completed step outputs from `src/lib/server/tasks/runner.ts` and skips only those exact step instances. Manual run queuing, cancellation, and live SSE replay are owned by `src/lib/server/tasks/manual-runs.ts`, leaving the HTTP route as transport. Shared execution event and target shapes live in `src/lib/types/task-execution.ts`; the server-only resolver contract lives in `src/lib/server/tasks/execution-types.ts`; LLM transcript formatting lives in `src/lib/server/tasks/llm-tokens.ts`; parallel loop fan-out lives in `src/lib/server/tasks/loop-runner.ts`. Shared LLM streaming and tool dispatch live in `src/lib/server/llm/tool-loop.ts`.

## Scheduling

`src/lib/server/scheduling/scheduler.ts` is device-wide. It evaluates cron and stale-after policies and pumps `work_queue` one task at a time. `src/lib/server/scheduling/scheduler-sync.ts` turns enabled task definitions into `scheduled_tasks` rows and cron registrations. Schedule completion, failure backoff, and interrupted-run recovery live in `src/lib/server/scheduling/scheduler-state.ts`. Recovery requeues interrupted work and resumes only when the current task content hash matches the durable run hash. `src/lib/server/scheduling/run-guard.ts` prevents a task from starting while another instance of the same task id is already active, including manual-vs-scheduled overlap. This is deliberate: all users share the same local LLM/GPU runtime.

The scheduler asks `agent-busy.ts` whether the agent is busy. The central busy check includes active chat LLM work, active task LLM work, and chat messages written in the last 10 minutes across all local user profiles. `runWhen: "idle"` only queues loose stale-after work when that check is clear. Cron/immediate work may start while the agent is busy; LLM-backed steps wait before using the model, while shell steps do not occupy the agent.

## Storage

```text
~/.assistant/app.sqlite
  scheduled_tasks
  scheduled_task_state
  work_queue
  task_runs
  task_run_steps
  task_run_events
  url_cache
  working_memories

~/.assistant/tasks/
  <task-id>.md

~/.assistant/users/<user-id>/
  settings.json
  .sessions.sqlite
  assets/
  identity/
  scratchpad/
```

Use app SQLite for state that must understand the whole device. Use per-user storage for private chat, identity, assets, preferences, and scratchpad data. Long-term semantic memory is reached through the `MemoryStore` boundary rather than the profile filesystem.

## App DB Layer

`src/lib/server/core/app-db/index.ts` is the device-wide SQLite facade. It owns schema initialization and returns one handle composed from focused stores: settings, scheduled tasks, work queue, and task run history. SQL statement preparation lives in `src/lib/server/core/app-db/statements.ts`; row mapping and JSON encoding stay in `src/lib/server/core/app-db/mappers.ts`. Device settings and user preference request validation live in `src/lib/server/core/settings-validation.ts`.

## Memory Layer

Application code talks to long-term memory through `src/lib/server/memory/store.ts`. `src/lib/server/memory/factory.ts` builds the current store adapter. The current backend is Mem0 OSS through `src/lib/server/memory/mem0.ts`, configured with Postgres/pgvector as Mem0's vector store. App code stores curated memories through Mem0 and keeps deterministic deduplication in `src/lib/server/memory/dedup.ts`. Config normalization, Mem0 setup, and pgvector table inspection for stats/projection/raw duplicate similarity live under `src/lib/server/memory/mem0/` so the store class stays focused on the app-level memory contract.

Keep deduplication policy in app code, not in a storage provider. `src/lib/server/memory/dedup.ts` owns the deterministic store-or-reinforce flow so storage adapters can share duplicate handling rules. The store interface separates backend ranking `relevance` from normalized semantic `similarity`; only `similarity` can trip deterministic duplicate thresholds. Mem0 search is relevance by default; `searchSimilar` reads raw similarity from Mem0's pgvector table because Mem0's public score may include ranking boosts. Visualization endpoints and backend-specific stats such as sectors or salience are optional backend capabilities.

Memory provenance and caller metadata are also app contracts. Callers may attach `metadata.provenance` with fields such as `source`, `sourceUrl`, `sourceFile`, `sourceMessageId`, `sourceRunId`, `sourceTool`, `observedAt`, `verifiedAt`, `confidence`, `domain`, and `supersededBy`. They may also attach plain metadata such as `domain`, `symbol`, `kind`, `theme`, `primary_sector`, and `tags`. `src/lib/server/memory/provenance.ts` normalizes those fields before any provider adapter stores the record. Adapters may persist arbitrary caller metadata, but they must not reinterpret provenance differently from the app contract.

Memory content should contain the durable fact itself. Dates, symbols, categories, source URLs, and lookup tags belong in metadata unless they are genuinely part of the fact. Deduplication uses stable metadata filters before comparing embeddings, so a similar sentence about a different security does not reinforce the wrong record.

Memory adapters must honor caller timeouts for search and context paths. The Mem0 adapter bounds context search and duplicate-similarity embedding requests so memory lookup cannot indefinitely block chat or task execution.

Model/tool loops must be bounded. Chat enforces its own turn limit in `src/lib/server/chat/execution.ts`; task and autonomy model turns share the bounded loop in `src/lib/server/llm/tool-loop.ts`.

## Working Memory And Autonomy

Short-term working memory is a time-indexed layer over the memory store, not a separate semantic backend. `src/lib/server/memory/working-memory.ts` stores the fact itself through `MemoryStore` with `memory_scope: "working"` and records `event_at` in `working_memories`.

`src/lib/server/autonomy/service.ts` checks `isAgentBusy()` and starts a model-backed autonomy turn when the device is idle. Working memories are context for that turn, not deterministic triggers. Clara may use normal tools such as `notify_user`, `remember_working_memory`, URL tools, or MCP tools, or she may do nothing. Foreground chat interrupts an active autonomy turn through `interruptAutonomy`; autonomy is idle work and must yield to the user.

Working memories can appear in `# Relevant Memory` when semantic search finds them relevant. They are also loaded by id through `working_memories` and injected as their own chat context block when `event_at` falls inside the configured `workingMemoryContext.pastDays` through `workingMemoryContext.futureDays` window.

The heartbeat itself is only the `system.heartbeat` liveness event emitted by `src/lib/server/observability/activity.ts`.

## Activity And Observability

`activity.ts` broadcasts autonomy, chat, tool, LLM, task, and system events. The browser activity panel and `hardware/unicorn_status_daemon.py` consume the same event vocabulary:

- `autonomy.*`
- `chat.*`
- `llm.*`
- `tool.*`
- `task.*`
- `system.*`

Task and autonomy run logs are filesystem logs under `~/.assistant/run-logs/<run-id>/`. Task live streams are in-memory SSE replay buffers for active or recently completed manual task runs; durable task run state lives in app SQLite.

## Code Organization Rules

- Keep route handlers thin.
- Put reusable runtime behavior in `src/lib/server`.
- Put shared data shapes in `src/lib/types`. UI code should import app contracts from there, not from `src/lib/server`.
- Keep core task Markdown in `data/tasks`.
- Keep user-created tasks as Markdown in `~/.assistant/tasks`.
- Keep task Markdown parsing, formatting, and file persistence behind `src/lib/server/tasks/markdown.ts`; implementation modules under `src/lib/server/tasks/markdown/` should stay private to that import surface.
- Keep globally reusable URL content in `url_cache` through `src/lib/server/content/url-cache.ts` and the `read_url` tool. Keep URL-to-markdown extraction in `src/lib/server/content/url-markdown.ts`. Summary generation uses the model-agnostic `ContentSummarizer` contract in `src/lib/server/content/summarizer.ts`; the current app-facing default is the local extractive Transformers.js backend in `src/lib/server/content/extractive-summarizer.ts`.
- Keep embedding HTTP calls in `src/lib/server/embeddings.ts`. Memory storage, memory search, previous-chat search, and indexing scripts must share that client instead of each owning OpenAI-compatible request code.
- Avoid compatibility shims for removed APIs. Refactor callers to the current task model.
