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
| `ASSISTANT_SUMMARIZER_MODEL` | `Xenova/multilingual-e5-small` | Local extractive summary embedding model |
| `ASSISTANT_TRANSFORMERS_CACHE` | `~/.assistant/models/transformers` | Transformers.js model cache directory |
| `ASSISTANT_AUTONOMY_INTERVAL_MS` | `300000` | Idle autonomy interval in milliseconds |
| `ACTIVITY_HEARTBEAT_MS` | `5000` | Observability liveness heartbeat interval in milliseconds |

## Settings Shape

```json
{
  "llmBaseUrl": "http://127.0.0.1:8080/v1",
  "llmApiKey": "local",
  "defaultModel": "qwen",
  "contextSize": 0,
  "workspace": "~/.assistant/users/user-1",
  "postRunHook": { "taskId": "post-run-retrospective" },
  "workingMemoryContext": {
    "pastDays": 7,
    "futureDays": 7
  },
  "memoryContext": {
    "enabled": true,
    "limit": 5,
    "minScore": 0.35,
    "maxChars": 1600,
    "timeoutMs": 1800
  },
  "memoryStore": {
    "mem0": {
      "userId": "user-1",
      "collectionName": "assistant_memories",
      "vectorStoreProvider": "pgvector",
      "vectorStoreConfig": {
        "host": "127.0.0.1",
        "port": 5432,
        "user": "assistant",
        "dbname": "assistant_memories"
      },
      "embeddingModel": "ibm-granite/granite-embedding-311m-multilingual-r2",
      "embeddingDims": 768,
      "disableHistory": true,
      "infer": false,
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
| `workspace` | Base path for `@/` expansion; defaults to the active user's data directory |
| `postRunHook.taskId` | Optional task to run after scheduled task completion |
| `workingMemoryContext` | Rolling time window for short-term working-memory chat context |
| `memoryContext` | Automatic curated memory context for chat |
| `memoryStore.mem0` | Mem0 settings for long-term memory |
| `mcpServers` | MCP server definitions |

The memory adapter uses Mem0 OSS with Postgres/pgvector as Mem0's vector store. Configure the Postgres connection through `memoryStore.mem0.vectorStoreConfig` or `MEM0_PGVECTOR_*` environment variables. The app owns curated-memory review and deterministic deduplication; Mem0 owns memory storage, retrieval, and provider integration. Memory and previous-chat search share `src/lib/server/embeddings.ts`, which defaults to IBM Granite's multilingual R2 embedding model at 768 dimensions through a local OpenAI-compatible endpoint at `http://127.0.0.1:8091/v1`. The pgvector table dimension must match `embeddingDims`.

URL summaries use the local extractive summarizer in `src/lib/server/content/extractive-summarizer.ts`. It embeds source sentences, ranks the most representative ones, and stores only source sentences as markdown. If the summarizer fails, URL content remains cached without a summary.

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
    user-1/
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

User agents and skills use shared overlay files under `~/.assistant/agents` and `~/.assistant/skills`. User tasks are Markdown files in `~/.assistant/tasks`.

Core task definitions are read-only in the UI. Edit them in the repo so assistant-owned behavior remains version-controlled.
