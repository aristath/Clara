# Conventions

- New app is SvelteKit 5 (SSR disabled, client-only via `ssr: false`)
- Workflows stored as JSON files in `app/data/workflows/`
- Settings stored in `app/settings.json` (merged with `.env` defaults)
- Agents and skills live as markdown files in root-level `agents/` and `skills/` directories
- Workflow execution uses OpenAI-compatible API (defaults to `localhost:8080/v1`)
- MCP servers configured per-project in settings.json (wiki, openmemory, searxng)

# Notes

- **No legacy app code** — root folder contains only data files (agents, skills, wiki, raw, workflows/.gitkeep). The "legacy app" is just static markdown files.
- **SSR is disabled** — `+layout.ts` sets `ssr: false`, so the entire app runs client-side. Server routes still exist for API calls.
- **Workflow executor has two code paths** — `executor.ts` contains both a loop-aware path (when a loop node is in the ready batch) and a parallel batch path. This is a weird split — same logic duplicated with slightly different behavior.
- **Loop node body is nested** — loop nodes contain their own `nodes` and `edges` arrays, creating a recursive graph structure. The editor uses a "drill stack" to navigate into loop bodies.
- **Agent system reads from root `agents/*.md`** — uses frontmatter parsing. Skills are loaded from `skills/*/SKILL.md` directories.
- **Chat uses OpenAI tool calling** — the chat endpoint streams responses and loops on tool calls, executing both builtin tools (file read/write, shell, fetch) and MCP tools.
- **Scheduler uses node-cron** — synced on every API request via `ensureWorkflowSchedulerStarted()`. Prevents concurrent runs per workflow via a `running` Set.
- **Settings merge** — `settings.json` overrides `.env` defaults. `llmBaseUrl` and `llmApiKey` fall back to `.env` if not in settings.json.
- **Workflow validation is strict** — custom validators (not Zod/joi) with detailed error messages. Cron schedules validated with `cron.validate()`.
- **Svelte 5 `$derived` values are getters, not plain values** — TypeScript sees them as functions. Use `$state` + `$effect` pattern for reactive values that need to be mutated or bound.
- **`$derivedFrom` doesn't exist** — use `$derived($storeName)` with auto-subscription syntax instead.
- **Store methods require `update` to be explicitly exported** — destructuring from `writable()` gives `update`, but it must be included in the return object.
- **`bind:value` cannot bind to `$derived` values** — use `$state` + `$effect` to sync.
- **Session store clears segmentCache on session switch** — prevents stale cache entries across sessions.
- **Streaming race condition guard** — check `sessionId === activeId` before persisting assistant messages during streaming.

# Decisions

- Chose Svelte 5 + SvelteKit for the new app — Svelte 5 runes (`$state`, `$effect`, `$props`) used throughout
- Chose `@xyflow/svelte` for the workflow canvas — provides drag-and-drop node graph with custom node components
- Chose OpenAI-compatible API over other LLM providers — uses the `openai` npm package with custom base URL
- Chose MCP (Model Context Protocol) for tool extension — connects to external MCP servers via stdio transport
- Chose flat JSON files for workflow persistence — no database, just `fs/promises` operations
- Session database at `~/.assistant/.sessions.sqlite` — two tables: `sessions` (id, name, created_at, updated_at, agent_id) and `messages` (id, session_id FK, role, content, created_at)
- All timestamps are unix integers (`Date.now()`) — easier to sort, query, and compare than ISO strings
