# Configuration

Base context wording and ordering use the [context template](context.md), with a shared optional `@/CONTEXT.md` override.
Clara separates device settings from user preferences. The [Go settings package](../packages/settings/README.md) owns defaults,
normalization and persisted settings contracts.
[Browser declarations](../apps/clara-ui/src/browser/types.d.ts) describe the API
for current clients; they do not define authorization or save policy.
[Go Core settings handlers](../packages/core/domains/settings.go) own the HTTP APIs and call that same owner directly.

## Settings ownership

Device settings in `~/.clara/shared/settings.json` include:

- LLM base URL/API key, selected `defaultModel`, `innerVoiceModel`, `reasoningLevels`, and `defaultReasoningEffort`;
- `contextSize` (default 0), `chatCompaction`, presence context count, and automatic recall policy in `memoryContext`;
- MCP connections/metadata, tool permissions, and the tool-intent guard;
- Songya MCP registration and automatic recall policy;
- URL summarizer and browser-search service addresses;
- activity heartbeat, generic/user autonomy, daily soul-update enablement;
- host microphone/output, autoplay, speech/breathing gains, and wake detector.

See [device settings](device-settings.md) for atomic saves and validation.

User preferences in `~/.clara/users/<user-id>/settings.json` include:

- `workspace` (defaults to the user's data directory); and
- `defaultBreathingPreset` (empty means Off).

`GET /api/settings` returns effective settings. Save each half through
`POST /api/settings/device` or `POST /api/settings/user-preferences`. The Android wrapper uses this same authenticated web interface.
Context and recall fields submitted to the user-preferences route are rejected with a scope error. These POST routes save their respective settings objects, not general merge
patches. Read the effective settings first, preserve the full relevant half, and
change only the intended fields. Most omitted fields normalize to defaults;
a few compatibility fields are explicitly retained. Never submit a tiny partial
object assuming every omitted value will stay intact. Success is `{ "ok": true }`;
read back through `GET /api/settings` to inspect effective values. Device settings
can contain credentials: do not put their full response into chat or logs.

Per-chat listening settings are session metadata. Speech is available in every chat. Browser listening pause is
stored locally per chat and included in foreground focus leases, not device settings.

## Tool-intent guard

Settings → Tools → Tool intent guard controls the enabled flag, user-request
trigger phrases and assistant action-claim phrases.
Guard notice wording is defined by `FORMAT_PRE_TURN_GUARD` and
`FORMAT_POST_TURN_GUARD` in the active CONTEXT template. `{{DATA}}` supplies the
matched phrases. Omitting a format suppresses its notice; code does not supply replacement wording.

The original phrase-based mechanism is retained: matching user requests receive
a pre-turn notice. If a matching assistant action claim ends a run before any
native tool call has executed, the runtime injects the post-turn
notice and continues, with at most two correction attempts. Reasoning-only
matches are ignored. Any earlier tool call satisfies
the run-level check, including pending or failed actions; the guard checks action
execution, not whether the result succeeded. Conversation goals remain removed.

## Initial chat setup

The default LLM address is `http://localhost:8080/v1`, API key `local`, and no
selected model. Set `defaultModel` to an ID served by the configured endpoint.
No chat model is started by Clara. Core discovers context capacity through the
provider/router; `contextSize` supplies an explicit ceiling or a size when the
endpoint lacks metadata. Metadata is cached for at most 60 seconds. With neither
known capacity nor an override, Core conservatively plans against 16384 tokens;
a large essential request can still exceed that budget and fail before dispatch.

The chat topbar's **Reasoning level** selector saves a choice per conversation in
server-side session metadata (`reasoning_effort`). It applies to the next chat run,
including job continuations, and survives refresh and restart. Worker runs
use their own optional `reasoning_effort`, defaulting to the lowest available
level rather than the parent chat's choice. In Settings, edit **Reasoning levels** as
comma-separated model-supported values ordered lowest to highest and choose a **Default reasoning level**.
Defaults for Qwen3.8-27B are `low, medium, xhigh`, with `xhigh` selected by default.
An override no longer present in the configured list falls back to the default.
Chat also offers `off`, which disables thinking through `enable_thinking:false`
and omits reasoning effort; it is a per-conversation choice, not a new configured
effort label or a playbook option. See [chat](chat.md#streaming-and-replay).
An empty list hides the selector and omits `reasoning_effort` from chat requests,
allowing the model/provider to use its own behavior. No browser storage is used
for these preferences.

Context uses a rolling window of recent messages, preserving the model response
reserve and safety margin. It never summarizes or rewrites the saved conversation.
Older messages remain in Markdown and can be retrieved with chat file tools.
See [chat](chat.md) for capacity checks and history retrieval.

## Runtime configuration

[Runtime settings](../data/runtime.json) hold the Core bind address, default profile,
service addresses, native executable paths, and speech process settings.
Go Core, its retained executor and the relevant Python services read this JSON
at startup. `server.hostname`/`port` configure the public Go listener. The private
Core and executor transports use mode-0600 `core.sock` and `execution.sock`
under `~/.clara`; neither is a Node application endpoint.
`internalMediaBaseUrl` and the mobile proxy target the public Go port. Edit
the file and restart the affected owners through the coordinated procedure in
[operations](operations.md#restart-and-rollback). There are no environment-variable
overrides.

The Go host reads the existing supplied `~/.clara/shared/service-auth.json`
credential through shared storage for private locality assertions. It never
creates or rotates that file. Verify its availability before cutover. During an
outage, cookie-authenticated requests can continue while local service shortcuts
remain closed until repair. Private proxy credentials never authenticate a public
service user or select a profile.
Saved-file and live speech recognition use [`data/audio.json`](../data/audio.json).

UI-managed settings, including LLM credentials and all memory settings, remain
in `~/.clara/shared/settings.json`. MCP headers contain their literal saved values.

## Memory configuration

Songya stores long-term memory as Markdown files under the registered MCP store,
normally `~/.clara/memory`. Its `config.json` controls query and record embeddings and the centralized retrieval policy. Clara only keeps the automatic-recall switch and `songyaBaseUrl` connection (default `http://127.0.0.1:8664`); result counts, thresholds and traversal controls live in Songya.
**Settings > Memory** shows the registered store and embedding configuration and
edits the automatic-recall invocation switch and Songya service URL.
See [engine integration](markdown-memory-engine.md).

Shared `memoryContext` contains only `enabled` (default true). Songya's saved
retrieval policy applies to foreground chats, self-directed thinking and private
inner-thought sessions. Memory access remains scoped to the requested owners;
Clara retains its general model-context budget. Counts, thresholds, searched and
returned record types and connection depth are edited in Songya's **Retrieval
settings**. See [memory](memory.md).

## Tools and instruction overlays

Tool permissions use exact names, including canonical `mcp__<server>__<tool>`
children. The profiles are Chat and Playbooks; durable autonomy uses normal Chat
permissions. See [tools](tools.md) and [autonomy](autonomy.md).

MCP servers have unique machine names and optional bounded title (120 chars)
and description (500 chars). Connection edits replace that server's pooled
connection while active runs drain the previous generation. Metadata-only edits
reuse the connection. Transports are stdio, streamable HTTP (`http`), and Clara's
older `/tools`/`/call` adapter (`http-adapter`). See [MCP configuration](tools.md#mcp-tools).

Shared overlays under `~/.clara/agents` and `~/.clara/skills` replace core resources
with the same ID. [Path expansion](path-expansion.md) always maps `@/` to the
shared `.clara` root, independently of `workspace`.

## Media, audio, and remote access

- [Images](images.md): private Image Workbench client configuration; the image application owns models, presets and defaults.
- [Voice](voice.md): speech settings, host devices, and wake detection; recognition uses [`data/audio.json`](../data/audio.json).
- [Breathing](breathing.md): saved recordings, presets, gain and output mixing.
- [Subconscious model](subconcious.md): the router `subconcious` alias, OpenAI API settings, and shared GPU handoff.
- [Android web access](android-replacement.md): the existing Cloudflare origin, loopback proxy, QR pairing and device cookies.

These are external runtime dependencies; enabling a setting is not evidence that
an adapter, model, microphone, or paired phone is ready. Inspect health/diagnostics
and the dependency's own status when investigating availability.
