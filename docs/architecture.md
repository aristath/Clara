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

Chat context has two automatic memory surfaces. Semantic memory search results are injected as `# Relevant Memory`. Time-relevant memory inside the configured rolling time window is also injected separately as `# Memory` so Clara can see current facts without treating them as deterministic commands.

The model also has explicit memory tools. `search_memories` is semantic and bounded for prompt-sized recall. `query_memory_ids` is the deterministic index lookup path: it queries the Mem0 pgvector/Postgres payload fields with structured filters and returns only a JSON array of matching IDs, leaving memory content retrieval to a follow-up step.

## Instructions

`src/lib/server/instructions/` owns model instruction resources: agent Markdown from `data/agents` plus skill Markdown from `data/skills` and `~/.clara/skills`. Chat and task execution both resolve agents through this module instead of owning separate prompt-resource loading paths.

- User task Markdown in `~/.clara/tasks`

~/.clara/app.sqlite

~/.clara/tasks/

~/.clara/users/<user-id>/

Task and autonomy run logs are filesystem logs under `~/.clara/run-logs/<run-id>/`. Task live streams are in-memory SSE replay buffers for active or recently completed manual task runs; durable task run state lives in app SQLite.

- Keep user-created tasks as Markdown in `~/.clara/tasks`.
- Keep task Markdown parsing, formatting, and file persistence behind `src/lib/server/tasks/markdown.ts`; implementation modules under `src/lib/server/tasks/markdown/` should stay private to that import surface.
- Keep globally reusable URL content in `url_cache` through `src/lib/server/content/url-cache.ts` and the `read_url` tool. Keep URL-to-markdown extraction in `src/lib/server/content/url-markdown.ts`. Summary generation uses the model-agnostic `ContentSummarizer` contract in `src/lib/server/content/summarizer.ts`; the current app-facing default is the local extractive Transformers.js backend in `src/lib/server/content/extractive-summarizer.ts`.
- Keep embedding HTTP calls in `src/lib/server/embeddings.ts`. Memory storage, memory search, previous-chat search, and indexing scripts must share that client instead of each owning OpenAI-compatible request code.
- Avoid compatibility shims for removed APIs. Refactor callers to the current task model.
