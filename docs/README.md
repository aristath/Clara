# Clara Documentation

This app is a local personal-infrastructure runtime with chat, scheduled automation, MCP tools, and profile-local storage.

## Quick Links

- [Architecture](architecture.md) - Runtime boundaries, persistence, and module map
- [Architecture Reset](architecture-reset.md) - Target architecture for trustworthy personal infrastructure
- [Android Product Goals](android-goals.md) - Complete native assistant scope and completion contract
- [Android Goals Traceability](android-goals-traceability.md) - Current implementation, acceptance evidence, and physical-phone closeout
- [Android Assistant Presence](android-assistant.md) - Default-assistant role, invocation surfaces, voice, context, and handoff
- [Android Attachments](android-attachments.md) - System picker, share targets, durable staging, and Cloudflare upload behavior
- [Android Phone Folders](android-phone-folders.md) - Persistent user-selected SAF trees, local editing, revocation, and upload
- [Android Capture](android-capture.md) - Photos, document scanning, QR review, and offline English/Greek OCR
- [Configuration](configuration.md) - Device settings, user preferences, MCP servers, and profile paths
- [Chat System](chat.md) - Sessions, streaming, tools, context compaction, and memory context
- [Tools](tools.md) - Built-in tools, MCP tools, and context-only tools
- [Cooking Tools](cooking.md) - Local Epicure models and Clara's sous-chef tool workflow
- [LLM Strings](llm-strings.md) - Editable model-facing text owned by the codebase
- [Agents](agents.md) - Agent markdown format and subagent execution
- [Skills](skills.md) - Skill format, loading, and overlay behavior
- [Path Expansion](path-expansion.md) - `@/` and `~/` expansion rules
- [Heartbeat](heartbeat.md) - App liveness signal
- [Autonomy](autonomy.md) - Clara's idle model-backed loop
- [Run Logging](run-logging.md) - Filesystem logs and live SSE run streams
- [API Reference](api.md) - Current API endpoints

## Key Concepts

**Chat** - Session-based conversations with streaming LLM responses, tool-call loops, agent selection, image/video/file attachments, and optional memory context injection.

**Tasks** - Scheduled automation. A task is a self-contained Markdown file with metadata, schedule, inputs, and inline steps. There is no separate reusable step-task registry.

**Tools** - Built-in tools and MCP tools exposed to the model as OpenAI-compatible function definitions. `read_url` uses the Rust URL summarizer service for cached article reading. Extra context tools such as `spawn_agent` and `load_skill` appear only when the execution context provides them.

**Heartbeat** - App liveness signal. It says the process is alive and does not run Clara.

**Autonomy** - Device-local idle loop. It wakes Clara with current context and tools so she can decide whether to act or do nothing.

**Storage** - `~/.clara/app.sqlite` is shared by the device for scheduler, queue, URL cache, events, and app-level state. User tasks live in `~/.clara/tasks`. User-private chat/settings/profile data is stored below `~/.clara/users/<user-id>/`.

**Scratchpad** - Profile-local temporary workspace files under `~/.clara/scratchpad/<user-id>`. Use it for drafts and conversational notes, not for memories, events, task work files, scheduled tasks, identity, or settings.

## Directory Map

```text
clara/
  apps/
    clara-web/           secondary React admin surface
  data/
    agents/       core agents
    skills/       core skills
    tasks/        core automation Markdown
  docs/           project documentation
  scripts/        maintenance and validation helpers
  src/
    tui/              foreground TypeScript terminal interface
    server/           Hono server entry and HTTP route adapter
    lib/server/       server runtime modules
    lib/types/        shared TypeScript data shapes
    server/routes/api/ thin HTTP/SSE API handlers
  systemd/        user service templates
```
