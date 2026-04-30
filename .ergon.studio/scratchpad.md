# Conventions

- New app is SvelteKit 5 (SSR disabled, client-only via `ssr: false`)
- Workflows stored as JSON files in `app/data/workflows/`
- Settings stored in `app/settings.json` (merged with `.env` defaults)
- Agents and skills live as markdown files in root-level `agents/` and `skills/` directories
- Workflow execution uses OpenAI-compatible API (defaults to `localhost:8080/v1`)
- MCP servers configured per-project in settings.json (wiki, openmemory, searxng)

# Notes

- **Root structure** — Root folder contains `agents/`, `skills/`, `wiki/`, `raw/`, and `app/` (the SvelteKit application). Workflow data lives at `app/data/workflows/`.
- **SSR is disabled** — `+layout.ts` sets `ssr: false`, so the entire app runs client-side. Server routes still exist for API calls.
- **Workflow executor loop modes** — Loop nodes have two execution strategies based on `concurrency` config: sequential (`concurrency === 1`) iterates items one-by-one calling `executeSteps()`; parallel (`concurrency > 1`) uses `runParallelLoop()` worker pool.
- **Loop node body is nested** — Loop nodes contain `body: FlowStep[]`, creating a recursive step structure. The editor renders loop bodies using recursive Svelte snippets (`{@render chain(...)}`, `{@render loopBlock(...)}`), not a drill stack.
- **Agent system reads from root `agents/*.md`** — uses frontmatter parsing. Skills are loaded from `skills/*/SKILL.md` directories.
- **Chat uses OpenAI tool calling** — the chat endpoint streams responses and loops on tool calls, executing both builtin tools (file read/write, shell, fetch) and MCP tools.
- **Scheduler uses node-cron** — synced on every API request via `ensureWorkflowSchedulerStarted()`. Prevents concurrent runs per workflow via a `running` Set.
- **Settings merge** — `settings.json` overrides `.env` defaults. `llmBaseUrl` and `llmApiKey` fall back to `.env` if not in settings.json.
- **Workflow validation is strict** — custom validators (not Zod/joi) with detailed error messages. Cron schedules validated with `cron.validate()`.
- **Svelte 5 `$derived` values are getters, not plain values** — TypeScript sees them as functions. Use `$state` + `$effect` pattern for reactive values that need to be mutated or bound.
- **`$derivedFrom` doesn't exist** — use `$derived($storeName)` with auto-subscription syntax instead.
- **Store methods require `update` to be explicitly exported** — destructuring from `writable()` gives `update`, but it must be included in the return object.
- **`bind:value` cannot bind to `$derived` values** — use `$state` + `$effect` to sync.
- **segmentCache cleared on session switch** — `segmentCache` is a local variable in `Chat.svelte`, cleared by a `$effect` watching `sessionId`. Not part of the session store.
- **Streaming race condition guard** — check `sessionId === activeId` before persisting assistant messages during streaming.

# Decisions

- Chose Svelte 5 + SvelteKit for the new app — Svelte 5 runes (`$state`, `$effect`, `$props`) used throughout
- Chose custom flexbox chain layout for workflow builder — not `@xyflow/svelte`; uses plain `<div>` elements with CSS flexbox and recursive Svelte snippets for loop rendering
- Chose OpenAI-compatible API over other LLM providers — uses the `openai` npm package with custom base URL
- Chose MCP (Model Context Protocol) for tool extension — connects to external MCP servers via stdio transport
- Chose flat JSON files for workflow persistence — no database, just `fs/promises` operations
- Session database at `~/.assistant/.sessions.sqlite` — two tables: `sessions` (id, name, created_at, updated_at, agent_id) and `messages` (id, session_id FK, role, content, created_at)
- Timestamps are mixed — unix integers (`Date.now()`) in SQLite session DB, ISO strings (`toISOString()`) in workflows and database definitions
- Overlay system for user customization — core assets at repo root, user overrides in `~/.assistant/`. Deep merge only for settings; all other assets are direct file override. Wiki and raw excluded (consumed by external MCP/skills, not the app).
- Overlay system implemented: `app/src/lib/server/overlay.ts` provides `OVERLAY_DIR`, `deepMerge()`, and `mergeFileLists()`. Settings deep-merges (mcpServers merged by name). Agents/skills/workflows/databases use file-list merging with overlay-wins semantics.
- `mkdirSync` must be imported from `node:fs`, not `node:fs/promises` — the promises API only has async `mkdir`.
- `loadSkill` in skills.ts tries overlay path first (override wins), falls back to core. `listSkills` reads from `mergeFileLists` results directly.
- Core workflow and database files stay as core until user manually migrates them to overlay.
