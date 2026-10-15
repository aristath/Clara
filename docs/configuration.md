# Configuration

Clara separates device settings from user preferences. The contract is
[DeviceSettings/UserPreferences](../packages/clara-shared/src/types.ts); defaults
and persistence are in [settings.ts](../src/lib/server/core/settings.ts), with
validation in [settings-validation.ts](../src/lib/server/core/settings-validation.ts).

## Settings ownership

Device settings in `~/.clara/shared/settings.json` include:

- LLM base URL/API key, selected `defaultModel`, `reasoningLevels`, and `defaultReasoningEffort`;
- MCP connections/metadata, tool permissions, and intent guard;
- Mem0 connection/model/scope settings;
- URL summarizer and browser-search service addresses;
- activity heartbeat, generic/user autonomy, daily soul-update enablement;
- Pipe enablement/port; and
- host microphone/output, autoplay, speech/breathing gains, and wake detector.

See [device settings](device-settings.md) for atomic saves, backup recovery, and
the explicit offline migration required for existing installations. SQLite's
original records remain untouched as a backup.

User preferences in `~/.clara/users/<user-id>/settings.json` include:

- `workspace` (defaults to the user's data directory);
- `contextSize` (default 0), rolling model context, and memory-context policy; and
- `defaultBreathingPreset` (empty means Off).

`GET /api/settings` returns effective settings. Save each half through
`POST /api/settings/device` or `POST /api/settings/user-preferences`. Android
receives a redacted safe projection and saves it through the governed Pipe
settings operations. Passwords/API keys are not part of that mobile projection.
Per-chat listening settings are session metadata. Speech is available in every chat. Browser listening pause is
stored locally per chat and included in foreground focus leases, not device settings.

## Initial chat setup

The default LLM address is `http://localhost:8080/v1`, API key `local`, and no
selected model. Set `defaultModel` to an ID served by the configured endpoint.
No chat model is started by Clara. Core discovers context capacity through the
provider/router; for endpoints without metadata, explicitly set `contextSize`.
Metadata is cached for at most 60 seconds. With neither known capacity nor a
trusted override, chat fails before dispatch.

The chat topbar's **Reasoning level** selector saves a choice per conversation in
server-side session metadata (`reasoning_effort`). It applies to the next chat run,
including goal/job continuations, and survives refresh and restart. Worker runs
use their own optional `reasoning_effort`, defaulting to the lowest available
level rather than the parent chat's choice. In Settings, edit **Reasoning levels** as
comma-separated model-supported values ordered lowest to highest and choose a **Default reasoning level**.
Defaults for Qwen3.8-27B are `low, medium, xhigh`, with `xhigh` selected by default.
An override no longer present in the configured list falls back to the default.
An empty list hides the selector and omits `reasoning_effort` from chat requests,
allowing the model/provider to use its own behavior. No browser storage is used
for these preferences.

Context uses a rolling window of recent messages, preserving the model response
reserve and safety margin. It never summarizes or rewrites the saved conversation.
Older messages remain in Markdown and can be retrieved with chat file tools.
See [chat](chat.md) for capacity checks and history retrieval.

## Runtime environment

Environment variables provide defaults or configure process adapters. Stored
settings take precedence for settings-backed values. Clara does not generally
load `.env` into its process; MCP header placeholders additionally read the
ignored checkout `.env` through the MCP adapter.

- `HOST` / `PORT`: HTTP bind, defaults `0.0.0.0` / `3000`.
- `CLARA_USER_ID` / `CLARA_DEFAULT_USER`: default profile, fallback `user-1`.
- `CLARA_APP_ROOT`: resource/checkout root; see [app-root.ts](../src/lib/server/core/app-root.ts).
- `LLM_BASE_URL` / `LLM_API_KEY`: default provider address/key.
- `CLARA_LLM_TIMEOUT_MS`: provider request timeout, default 30 minutes.
- `ACTIVITY_HEARTBEAT_MS`: default liveness interval, 1500 ms.
- `ACTIVITY_BUFFER_SIZE`: in-memory activity history, default 5000, minimum 100.
- `CLARA_AUTOMATION_CATCHUP_MS`: scheduled catch-up horizon, default 24 hours.
- `CLARA_AUTOMATION_RESCAN_MS`: maximum scheduler rescan interval, default one hour.
- `CLARA_INTERNAL_MEDIA_BASE_URL`: provider-reachable Core origin for temporal media;
  otherwise Core uses its local HTTP port. See [messages.ts](../src/lib/server/chat/messages.ts).

The repeat guard supports `CLARA_LOOP_GUARD=off`, `CLARA_LOOP_GUARD_ACTION`
(`heal` or `log`, default `heal`), `CLARA_LOOP_GUARD_MAX_RETRIES` (3),
`CLARA_LOOP_GUARD_WINDOW_BYTES` (262144), `CLARA_LOOP_GUARD_REPEATS` (30), and
`CLARA_LOOP_GUARD_CHECK_INTERVAL_MS` (5000). Rate-limit recovery uses
`CLARA_LLM_RATE_LIMIT_MAX_RETRIES` (8) and `CLARA_LLM_RATE_LIMIT_COOLDOWN_MS` (65000).
Sources: [repeat detector](../src/lib/server/llm/repetition-guard.ts) and
[guarded completions](../src/lib/server/llm/loop-protected-chat.ts).

## Memory and embeddings

`memoryStore.backend` selects `mem0` (the default when absent) or the staged
`markdown` engine for both ordinary memory and legacy capture. Switching does
not import or migrate data. Keep the current setting until the migration and
activation plan is agreed. See [engine integration](markdown-memory-engine.md).

`memoryStore.mem0` supplies backend settings. Environment fallbacks include
`MEM0_USER_ID`, `MEM0_COLLECTION`, `MEM0_VECTOR_STORE_PROVIDER`,
`MEM0_EMBEDDER_PROVIDER`, `MEM0_LLM_PROVIDER`, `MEM0_DISABLE_HISTORY`, and `MEM0_INFER`.
`MEM0_EMBEDDING_BASE_URL`, `MEM0_EMBEDDING_API_KEY`, `MEM0_EMBEDDING_MODEL`, and
`MEM0_EMBEDDING_DIMS` configure embeddings. `MEM0_LLM_BASE_URL`, `MEM0_LLM_API_KEY`,
and `MEM0_LLM_MODEL` configure memory inference separately from chat.

Postgres fallbacks are `MEM0_PGVECTOR_HOST`, `MEM0_PGVECTOR_PORT`,
`MEM0_PGVECTOR_DATABASE`, `MEM0_PGVECTOR_USER`, and `MEM0_PGVECTOR_PASSWORD`.
`OPENAI_API_KEY` is a fallback for adapter API keys. Defaults and precedence are
in [Mem0 config](../src/lib/server/memory/mem0/config.ts) and
[embeddings.ts](../src/lib/server/embeddings.ts). See [memory](memory.md) before
changing scope, collection, dimensions, or model.

## Tools and instruction overlays

Tool permissions use exact names, including canonical `mcp__<server>__<tool>`
children. Chat and autonomy profiles exist; the current durable autonomy path
uses normal chat permissions. See [tools](tools.md) and [autonomy](autonomy.md).
The intent guard's user-trigger phrases inject a tool-use notice; assistant
action-claim phrases trigger corrective continuation when a turn claims action
without tools. It does not verify that an external action succeeded.

MCP servers have unique machine names and optional bounded title (120 chars)
and description (500 chars). Connection edits replace that server's pooled
connection while active runs drain the previous generation. Metadata-only edits
reuse the connection. Transports are stdio, streamable HTTP (`http`), and Clara's
older `/tools`/`/call` adapter (`http-adapter`). See [MCP configuration](tools.md#mcp-tools).

Shared overlays under `~/.clara/agents` and `~/.clara/skills` replace core resources
with the same ID. [Path expansion](path-expansion.md) always maps `@/` to the
shared `.clara` root, independently of `workspace`.

## Media, audio, and phone transport

- [Images](images.md): `IMAGEGEN_BASE_URL`, `IMAGEGEN_MODEL`, `IMAGEGEN_TIMEOUT_MS`.
- [Voice](voice.md): `TTS_BASE_URL`, `TTS_TIMEOUT_MS`, `ASR_BASE_URL`, host devices,
  wake detection, and recorded-audio `CLARA_ASR_BACKEND`/Whisper configuration.
- [Breathing](breathing.md): CPU models, presets, output mixing, and runtime variables.
- [Small language model](slm.md): the router `slm` alias, OpenAI API settings, and shared GPU handoff.
- [Himalaya](himalaya.md): `CLARA_HIMALAYA_BIN` and provider configuration.
- [Pipe](pipe.md): loopback listeners, Cloudflare proxy file, and pairing credentials.

These are external runtime dependencies; enabling a setting is not evidence that
an adapter, model, microphone, or paired phone is ready. Inspect health/diagnostics
and the dependency's own status when investigating availability.
