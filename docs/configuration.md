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
  "memoryStore": {
    "backend": "openmemory",
    "mem0": {
      "userId": "assistant",
      "collectionName": "assistant_memories",
      "vectorStoreProvider": "pgvector",
      "vectorStoreConfig": {
        "host": "127.0.0.1",
        "port": 5432,
        "user": "assistant",
        "dbname": "assistant_memories"
      },
      "disableHistory": true,
      "embeddingModel": "text-embedding-3-small",
      "embeddingDims": 1536,
      "duplicateThreshold": 0.9
    }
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
| `memoryContext` | Automatic curated memory context for chat |
| `memoryStore.backend` | Active long-term memory backend: `openmemory` or `mem0` |
| `memoryStore.mem0` | Mem0 OSS settings used when the backend is `mem0` |
| `mcpServers` | MCP server definitions |

`mem0` uses the `mem0ai/oss` SDK. The intended vector store is `pgvector`; configure the Postgres connection through `memoryStore.mem0.vectorStoreConfig` or the `MEM0_PGVECTOR_*` / `PG*` environment variables. Mem0's own history store is disabled by default because the app owns curated-memory review and deduplication. If embeddings do not come from OpenAI, set `embeddingBaseUrl`, `embeddingApiKey`, `embeddingModel`, and `embeddingDims` explicitly; the pgvector table dimension must match `embeddingDims`. For pgvector retrieval, the app converts Postgres cosine distance into normalized relevance and only exposes semantic `similarity` from the explicit Mem0 similarity path.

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
