# Architecture

The app is intentionally split around runtime responsibilities rather than around UI screens.

## Runtime Boundaries

```text
Svelte UI
  -> src/routes/api/*              thin HTTP and SSE handlers
  -> src/lib/server/chat-runner.ts chat LLM loop and run state
  -> src/lib/server/pipeline-executor.ts task and pipeline execution
  -> src/lib/server/agent-busy.ts central agent busy/idle state
  -> src/lib/server/scheduler.ts   cron, stale checks, queue pump
  -> src/lib/server/app-db.ts      device-wide SQLite state
  -> src/lib/server/db.ts          active user's chat/run SQLite state
```

API routes should stay small. They validate request shape, choose status codes, and delegate to server modules. Long-lived execution state does not belong in route files.

## Chat Flow

`src/routes/api/chat/+server.ts` handles GET/POST/DELETE for chat run streams and cancellation. It delegates run creation, streaming, persistence throttling, tool loops, activity events, context compaction, and agent-busy bookkeeping to `src/lib/server/chat-runner.ts`.

Chat runs write assistant text into the active user's `.sessions.sqlite` while streaming. When a chat finishes or is cancelled, the runner wakes the scheduler so idle pipeline work does not wait for the next timer tick.

## Task And Pipeline Flow

`src/lib/server/task-pipelines.ts` loads definitions from these places:

- Core task Markdown in `data/tasks` and core pipeline Markdown in `data/pipelines`
- User tasks in `~/.assistant/tasks`
- User pipelines in `~/.assistant/pipelines`

Core definitions win when ids collide and cannot be edited or deleted through the UI. User task and pipeline definitions are validated before save.

`src/lib/server/pipeline-executor.ts` executes pipeline steps. It resolves task references at runtime, applies template substitution, enforces task/step timeouts, waits for agent-idle before LLM-backed steps, emits SSE events, and writes run logs.

## Scheduling

`src/lib/server/scheduler.ts` is device-wide. It syncs enabled pipelines into `scheduled_tasks`, evaluates cron and stale-after policies, and pumps `work_queue` one pipeline at a time. `src/lib/server/pipeline-run-guard.ts` prevents a pipeline from starting while another instance of the same pipeline id is already active, including manual-vs-scheduled overlap. This is deliberate: all users share the same local LLM/GPU runtime.

The scheduler asks `agent-busy.ts` whether the agent is busy. The central busy check includes active chat LLM work, active pipeline LLM work, and chat messages written in the last 10 minutes across all local user profiles. `runWhen: "idle"` only queues loose stale-after work when that check is clear. Cron/immediate work may start while the agent is busy; LLM-backed steps wait before using the model, while shell steps do not occupy the agent.

## Storage

```text
~/.assistant/app.sqlite
  scheduled_tasks
  scheduled_task_state
  work_queue
  url_cache

~/.assistant/tasks/
  <task-id>.md

~/.assistant/pipelines/
  <pipeline-id>.md

~/.assistant/users/<user-id>/
  settings.json
  .sessions.sqlite
  assets/
  identity/
  scratchpad/
```

Use app SQLite for state that must understand the whole device. Use per-user storage for private chat, identity, assets, memory, and scratchpad data.

## Memory Layer

Application code talks to long-term memory through `src/lib/server/memory-store.ts`. `src/lib/server/memory-store-factory.ts` selects the active backend. The app ships adapters for OpenMemory (`src/lib/server/openmemory.ts`) and Mem0 OSS (`src/lib/server/mem0.ts`). The Mem0 adapter is configured for pgvector by default, with Mem0's internal history disabled unless explicitly enabled. For pgvector, the adapter uses Mem0 for writes and CRUD shape, then queries Postgres directly for retrieval so cosine distance is converted into normalized app-level relevance and similarity.

Keep deduplication policy in app code, not in a storage provider. `src/lib/server/memory-dedup.ts` owns the deterministic store-or-reinforce flow so backends can share duplicate handling rules. The store interface separates backend ranking `relevance` from normalized semantic `similarity`; only `similarity` can trip deterministic duplicate thresholds. OpenMemory exposes ranking relevance, not dedup-safe similarity. Mem0 search is relevance by default, while `searchSimilar` applies the configured duplicate threshold before exposing a match as similarity-eligible. Visualization endpoints and backend-specific stats such as sectors or salience are optional backend capabilities.

## Activity And Observability

`activity.ts` broadcasts chat, tool, LLM, and pipeline events. The browser activity panel and `hardware/unicorn_status_daemon.py` consume the same event vocabulary:

- `chat.*`
- `llm.*`
- `tool.*`
- `pipeline.*`
- `system.*`

Pipeline run logs are filesystem logs under `~/.assistant/run-logs/<run-id>/`. The run registry is an in-memory SSE replay buffer for active or recently completed manual pipeline runs.

## Code Organization Rules

- Keep route handlers thin.
- Put reusable runtime behavior in `src/lib/server`.
- Put shared data shapes in `src/lib/types`.
- Keep core task Markdown in `data/tasks` and core pipeline Markdown in `data/pipelines`.
- Keep user-created tasks as Markdown in `~/.assistant/tasks` and user-created pipelines as Markdown in `~/.assistant/pipelines`.
- Keep globally reusable URL content in `url_cache` through `src/lib/server/url-cache.ts` and the `read_url` tool. Keep URL-to-markdown extraction in `src/lib/server/url-markdown.ts` so deterministic scripts and tools share the same HTTP, Obscura, and Readability path instead of embedding bespoke fetch logic.
- Avoid compatibility shims for removed APIs. Refactor callers to the current task/pipeline model.
