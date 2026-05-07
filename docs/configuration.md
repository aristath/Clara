# Configuration

Settings control the LLM endpoint, MCP servers, workspace path, memory injection, and post-run hooks.

## Ownership

Settings are split by ownership.

Device settings live in `~/.assistant/app.sqlite` and are loaded through
`src/lib/server/core/settings.ts`. If no device settings have been saved yet,
the app uses environment-backed defaults.

User preferences live in `~/.assistant/users/<user-id>/settings.json` and are
merged over device settings only when building the effective settings object
returned to the app. User preference files are not a source for device settings.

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
  "postRunHook": { "taskId": "post-run-retrospective" },
  "memoryContext": {
    "enabled": true,
    "limit": 5,
    "minScore": 0.35,
    "maxChars": 1600,
    "timeoutMs": 1800
  },
  "memoryStore": {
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
      "embeddingModel": "ibm-granite/granite-embedding-311m-multilingual-r2",
      "embeddingDims": 768,
      "duplicateThreshold": 0.96
    }
  },
  "mcpServers": []
}
```

| Field | Purpose |
|---|---|
| `llmBaseUrl` | OpenAI-compatible API base URL |
| `llmApiKey` | API key |
| `defaultModel` | Model used for chat and task LLM calls |
| `contextSize` | Token threshold for chat compaction; `0` disables |
| `workspace` | Base path for `@/` expansion |
| `postRunHook.taskId` | Optional task to run after scheduled task completion |
| `memoryContext` | Automatic curated memory context for chat |
| `memoryStore.mem0` | Mem0 OSS settings for long-term memory |
| `mcpServers` | MCP server definitions |

Mem0 uses the `mem0ai/oss` SDK. The intended vector store is `pgvector`; configure the Postgres connection through `memoryStore.mem0.vectorStoreConfig` or the `MEM0_PGVECTOR_*` / `PG*` environment variables. Mem0's own history store is disabled by default because the app owns curated-memory review and deduplication. The app defaults to IBM Granite's multilingual R2 embedding model at 768 dimensions with a 0.96 deterministic dedupe threshold; set `embeddingBaseUrl` and `embeddingApiKey` for the local OpenAI-compatible embedding endpoint. The pgvector table dimension must match `embeddingDims`. For pgvector retrieval, the app converts Postgres cosine distance into normalized relevance and only exposes semantic `similarity` from the explicit Mem0 similarity path.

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
```

User agents and skills use overlay files under `~/.assistant/users/<user-id>/agents` and `skills`. User tasks are Markdown files in `~/.assistant/tasks`.

Core task definitions are read-only in the UI. Edit them in the repo so assistant-owned behavior remains version-controlled.
