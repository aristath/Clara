# Configuration

Configuration controls the LLM endpoint, MCP servers, and runtime behavior. It uses a three-layer merge system: **defaults → `.env` → `settings.json` → overlay `settings.json`**.

## Environment Variables

File: `.env` (in project root)

| Variable | Default | Description |
|---|---|---|
| `LLM_BASE_URL` | `http://localhost:8080/v1` | Base URL for the OpenAI-compatible API |
| `LLM_API_KEY` | `local` | API key for the LLM endpoint |

## Core Settings

File: `settings.json` (in project root)

These are the default settings bundled with the app. Users should not edit this file directly — use the overlay system instead.

```json
{
  "llmBaseUrl": "http://192.168.1.11:8080/v1",
  "llmApiKey": "local",
  "defaultModel": "qwen36-35b-a3b-q8",
  "postRunHook": { "workflowId": "post-run-retrospective" },
  "memoryContext": {
    "enabled": true,
    "limit": 5,
    "minScore": 0.35,
    "maxChars": 1600,
    "timeoutMs": 1800
  },
  "mcpServers": [ ... ]
}
```

### Settings Schema

| Field | Type | Required | Description |
|---|---|---|---|
| `llmBaseUrl` | string | Yes | Base URL for the OpenAI-compatible API |
| `llmApiKey` | string | Yes | API key (sent as `Authorization: Bearer <key>`) |
| `defaultModel` | string | Yes | Model ID to use for all LLM calls |
| `mcpServers` | MCPServerConfig[] | No | MCP server configurations |
| `contextSize` | number | No | Token limit for context compaction (0 = disabled) |
| `workspace` | string | No | Base directory for `@/` prefix expansion (default: `~/.assistant`) |
| `postRunHook` | `{ workflowId: string }` | No | Workflow to run after every scheduled workflow |
| `memoryContext` | object | No | Automatic curated OpenMemory context injection settings |

### Memory Context Schema

| Field | Type | Default | Description |
|---|---|---:|---|
| `enabled` | boolean | `true` | Enable automatic curated OpenMemory injection before chat calls |
| `limit` | number | `5` | Maximum memories to retrieve |
| `minScore` | number | `0.35` | Minimum OpenMemory match score to inject; score scale depends on the backend |
| `maxChars` | number | `1600` | Character budget for injected memories |
| `timeoutMs` | number | `1800` | OpenMemory lookup timeout; chat continues without memory context on failure |

### MCPServerConfig Schema

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | Yes | Server identifier (used for merging) |
| `command` | string | Yes | Executable to run |
| `args` | string[] | No | Arguments to pass |
| `env` | Record\<string, string\> | No | Environment variables for the process |

Example MCP servers:

```json
{
  "mcpServers": [
    {
      "name": "searxng",
      "command": "npx",
      "args": ["-y", "mcp-searxng"],
      "env": { "SEARXNG_URL": "http://localhost:8888" }
    },
    {
      "name": "openmemory",
      "command": "sh",
      "args": ["-c", "exec npx -y openmemory-js mcp 2>>/tmp/openmemory-mcp.stderr.log"],
      "env": {
        "OM_EMBEDDINGS": "openai",
        "OM_TIER": "deep",
        "OM_VEC_DIM": "768",
        "OM_OPENAI_BASE_URL": "http://127.0.0.1:8091/v1",
        "OM_OPENAI_API_KEY": "local",
        "OM_OPENAI_MODEL": "hf_ggml-org_embeddinggemma-300M-Q8_0.gguf",
        "OM_DB_PATH": "/home/user/.local/share/openmemory/openmemory.sqlite"
      }
    }
  ]
}
```

## Overlay System

The overlay lives at `~/.assistant/` and lets you customize everything without modifying core files.

### How It Works

**Settings** — Deep-merged. Overlay values override core values. Arrays are replaced except `mcpServers`, which is merged by `name` field.

**Agents, Skills, Workflows** — File-list merging. The overlay directory mirrors the core structure. If you have `~/.assistant/agents/researcher.md`, it overrides `data/agents/researcher.md`. Files that only exist in the overlay are added. Files that only exist in core remain available until manually migrated.

**Wiki and Raw** — Excluded from the overlay. These are consumed by external MCP/skills, not the app.

### Overlay Directory Structure

```
~/.assistant/
├── settings.json          # Overrides settings (deep-merged)
├── agents/
│   └── researcher.md      # Overrides data/agents/researcher.md
├── skills/
│   └── graphify/
│       └── SKILL.md       # Overrides data/skills/graphify/SKILL.md
├── workflows/
│   └── my-workflow.json   # Overrides data/workflows/my-workflow.json
└── run-logs/              # Auto-created, contains workflow run logs
```

### Settings Merge Behavior

```
defaults (.env)
    ↓
settings.json (core) — deep-merged, overlay wins on conflicts
    ↓
~/.assistant/settings.json (overlay) — deep-merged, overlay wins
```

**Deep merge rules:**
- Objects are recursively merged
- `mcpServers` array is merged by `name` field (not replaced)
- Everything else: overlay value replaces core value entirely

### File Cache

The overlay system caches file lists for 5 seconds to avoid repeated directory scans. Cache is invalidated on workflow saves.

## Runtime Defaults

```typescript
const defaults = {
  llmBaseUrl: "http://localhost:8080/v1",
  llmApiKey: "local",
  defaultModel: "",
  mcpServers: [],
  contextSize: 0,
  workspace: "~/.assistant",
}
```

## API Keys and Security

- The API key is sent as `Authorization: Bearer <key>` to the LLM endpoint
- If your LLM server doesn't require auth, set `llmApiKey` to any value (it's always sent)
- The key is stored in `settings.json` — ensure this file is not committed to version control if it contains sensitive values
- Add `settings.json` to `.gitignore` if you have sensitive values in it
