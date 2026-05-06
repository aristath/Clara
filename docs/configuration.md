# Configuration

Settings control the LLM endpoint, MCP servers, workspace path, memory injection, and post-run hooks.

## Merge Order

Effective settings are deep-merged in this order:

```text
defaults from src/lib/server/settings.ts
repo settings.example.json, when copied to settings.json for local defaults
~/.assistant/shared/settings.json       device-wide shared settings
~/.assistant/users/<user-id>/settings.json
```

The active user's file wins last. `mcpServers` arrays merge by `name`; other arrays replace.

## Environment Defaults

| Variable | Default | Purpose |
|---|---|---|
| `LLM_BASE_URL` | `http://localhost:8080/v1` | OpenAI-compatible API base URL |
| `LLM_API_KEY` | `local` | API key sent as bearer auth |

## Settings Shape

```json
{
  "llmBaseUrl": "http://127.0.0.1:8080/v1",
  "llmApiKey": "local",
  "defaultModel": "qwen",
  "contextSize": 0,
  "workspace": "~/.assistant",
  "postRunHook": { "pipelineId": "post-run-retrospective" },
  "memoryContext": {
    "enabled": true,
    "limit": 5,
    "minScore": 0.35,
    "maxChars": 1600,
    "timeoutMs": 1800
  },
  "mcpServers": []
}
```

| Field | Purpose |
|---|---|
| `llmBaseUrl` | OpenAI-compatible API base URL |
| `llmApiKey` | API key |
| `defaultModel` | Model used for chat and pipeline LLM calls |
| `contextSize` | Token threshold for chat compaction; `0` disables |
| `workspace` | Base path for `@/` expansion |
| `postRunHook.pipelineId` | Optional pipeline to run after scheduled pipeline completion |
| `memoryContext` | Automatic curated OpenMemory context for chat |
| `mcpServers` | MCP server definitions |

## MCP Server Example

```json
{
  "mcpServers": [
    {
      "name": "searxng",
      "command": "npx",
      "args": ["-y", "mcp-searxng"],
      "env": { "SEARXNG_URL": "http://localhost:8888" }
    }
  ]
}
```

## Profile Paths

```text
~/.assistant/
  app.sqlite
  shared/
    settings.json
    telegram-state.json
  users/
    aristath/
      settings.json
      .sessions.sqlite
      assets/
      identity/
      scratchpad/
```

`app.sqlite` is shared across the device for scheduler and queue state. User-private data stays under each profile.

## Core And User Definitions

Core definitions are repo files:

```text
data/agents/
data/skills/
data/tasks/
data/pipelines/
```

User agents and skills use overlay files under `~/.assistant/users/<user-id>/agents` and `skills`. User tasks are Markdown files in `~/.assistant/tasks`. User pipelines are Markdown files in `~/.assistant/pipelines`.

Core task and pipeline definitions are read-only in the UI. Edit them in the repo so assistant-owned behavior remains version-controlled.
