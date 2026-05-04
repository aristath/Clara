# Assistant — Documentation

A personal AI assistant platform with workflow automation, session-based chat, and extensible tooling.

## Quick Links

- **[Configuration](configuration.md)** — Settings, `.env`, overlay system, MCP server setup
- **[Workflow Engine](workflows.md)** — Step types, loops, conditions, template substitution
- **[Chat System](chat.md)** — Sessions, streaming, tool calls, context compaction
- **[Tools](tools.md)** — Built-in tools, MCP integration, tool contexts
- **[Agents](agents.md)** — Agent system, frontmatter format, skills integration
- **[Skills](skills.md)** — Skill format, loading, usage
- **[Path Expansion](path-expansion.md)** — `@/` and `~/` prefix system for file paths
- **[Scheduler](scheduler.md)** — Cron scheduling, post-run hooks
- **[Run Logging](run-logging.md)** — Run logs, debugging
- **[Unicorn HAT](unicorn-hat.md)** — Raspberry Pi LED activity display daemon
- **[API Reference](api.md)** — All API endpoints

## Architecture at a Glance

```
┌─────────────────────────────────────────────────────────┐
│                     Frontend (Svelte 5)                  │
│  Chat UI · Workflow Builder · Settings UI · Session List │
└──────────────────────┬──────────────────────────────────┘
                       │ HTTP / SSE
┌──────────────────────▼──────────────────────────────────┐
│              SvelteKit API Routes                         │
│  /api/chat      /api/sessions/*    /api/workflows/*       │
│  /api/agents    /api/settings      /api/skills           │
└────┬──────────────┬──────────────────┬───────────────────┘
     │              │                  │
┌────▼────┐  ┌──────▼──────┐  ┌───────▼────────┐
│  Chat   │  │  Workflow   │  │  Agent/Skill   │
│  Engine │  │  Executor   │  │  Resolver      │
│         │  │             │  │                │
│ Streaming│  │ Step graph  │  │ Frontmatter    │
│ LLM loop │  │ Loops,      │  │ Skill loading  │
│ Tool exec│  │ Conditions  │  │                │
│ MCP call │  │ Shell exec  │  │                │
└────┬────┘  └──────┬──────┘  └────────────────┘
     │              │
     │         ┌────▼──────────┐
     │         │  Scheduler    │
     │         │  node-cron    │
     │         │  Post-run     │
     │         │  Hooks        │
     │         └───────────────┘
     │
┌────▼────────────────────────────────────────────────────┐
│              LLM (OpenAI-compatible API)                  │
│  http://localhost:8080/v1  (or configured URL)           │
└─────────────────────────────────────────────────────────┘
     │              │              │
┌────▼────┐  ┌──────▼──────┐  ┌──▼──────────────┐
│ SQLite  │  │  MCP Servers │  │  Filesystem     │
│ Sessions│  │  (stdio)     │  │  /data, ~/.assistant/
└─────────┘  └──────────────┘  └─────────────────┘
```

## Key Concepts

**Workflows** — JSON-defined step graphs that orchestrate LLM calls, shell commands, loops, and conditions. Each step outputs text that downstream steps can reference via template substitution (`{{stepId.output}}`).

**Chat** — Session-based conversations with streaming LLM responses, automatic tool-call loops, and context compaction. Supports agent selection for custom system prompts.

**Tools** — The LLM can call built-in tools (file I/O, shell, URL fetching) and MCP tools (external servers for search, memory, database queries). Tools are injected as OpenAI function definitions.

**Agents** — Markdown files with frontmatter that define a system prompt, temperature, and associated skills. Selecting an agent changes the system prompt and available capabilities.

**Skills** — Markdown files (in `skills/<name>/SKILL.md`) that provide specialized instructions. The LLM can load them on-demand via the `use_skill` tool.

**Overlay** — User customization layer at `~/.assistant/`. Settings deep-merge; agents, skills, workflows, and databases use file-list merging with overlay-wins semantics.

**Scheduler** — Cron-based workflow execution today, with app-level scheduler state stored in `~/.assistant/app.sqlite` for device-wide coordination as the scheduler grows beyond cron. Runs are logged to `~/.assistant/run-logs/` and can trigger post-run hooks.

## Tech Stack

- **Frontend:** Svelte 5 (SSR disabled, client-only)
- **Runtime:** SvelteKit (Node adapter)
- **Database:** SQLite via `better-sqlite3` (`~/.assistant/app.sqlite` for app/device state, per-user `.sessions.sqlite` for chat/run history)
- **LLM:** OpenAI SDK with custom base URL (OpenAI-compatible API)
- **Tools:** MCP SDK (stdio transport)
- **Scheduling:** node-cron
- **Workflow storage:** Flat JSON files

## Directory Structure

```
assistant/
├── src/                      # SvelteKit application
│   ├── lib/                  # Shared libraries
│   │   ├── components/       # Svelte components
│   │   ├── server/           # Server-side modules
│   │   ├── store/            # Svelte stores
│   │   └── types/            # TypeScript types
│   └── routes/               # API routes + pages
│       └── api/              # REST endpoints
├── data/                     # Core data (agents, skills, workflows)
│   ├── agents/
│   ├── skills/
│   └── workflows/
├── wiki/                     # Wiki data (consumed by MCP)
├── raw/                      # Raw data files
├── hardware/                 # Optional hardware microservices
├── systemd/                  # User service templates
├── settings.json             # Default settings
├── .env                      # Environment variables
└── docs/                     # This documentation
```

## Getting Started

1. Install dependencies: `npm install`
2. Configure your LLM endpoint in `settings.json` or `~/.assistant/settings.json`
3. Start the dev server: `npm run dev`
4. Open `http://localhost:5173`

The app requires an OpenAI-compatible API endpoint (e.g., Ollama, vLLM, llama.cpp). See [Configuration](configuration.md) for details.
