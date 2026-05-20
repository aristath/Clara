# Clara Documentation

This app is a local personal-infrastructure runtime with chat, scheduled automation, MCP tools, and profile-local storage.

## Quick Links

- [Architecture](architecture.md) - Runtime boundaries, persistence, and module map
- [Architecture Reset](architecture-reset.md) - Target architecture for trustworthy personal infrastructure
- [Configuration](configuration.md) - Device settings, user preferences, MCP servers, and profile paths
- [Tasks](tasks.md) - Current scheduled automation Markdown format and execution rules
- [Chat System](chat.md) - Sessions, streaming, tools, context compaction, and memory context
- [Tools](tools.md) - Built-in tools, MCP tools, and context-only tools
- [LLM Strings](llm-strings.md) - Editable model-facing text owned by the codebase
- [Agents](agents.md) - Agent markdown format and subagent execution
- [Skills](skills.md) - Skill format, loading, and overlay behavior
- [Path Expansion](path-expansion.md) - `@/` and `~/` expansion rules
- [Scheduler](scheduler.md) - Cron, interval-style stale checks, queueing, and idle awareness
- [Heartbeat](heartbeat.md) - App liveness signal
- [Autonomy](autonomy.md) - Clara's idle model-backed loop
- [Avatar Kiosk](avatar-kiosk.md) - Separate display service owned and deployed from this repo
- [Run Logging](run-logging.md) - Filesystem logs and live SSE run streams
- [Unicorn HAT](unicorn-hat.md) - Raspberry Pi LED activity daemon
- [API Reference](api.md) - Current API endpoints

## Key Concepts

**Chat** - Session-based conversations with streaming LLM responses, tool-call loops, agent selection, image assets, and optional memory context injection.

**Tasks** - Scheduled automation. A task is a self-contained Markdown file with metadata, schedule, inputs, and inline steps. There is no separate reusable step-task registry.

**Tools** - Built-in tools and MCP tools exposed to the model as OpenAI-compatible function definitions. `read_url` provides a global cached URL markdown layer. Extra context tools such as `spawn_agent` and `load_skill` appear only when the execution context provides them.

**Heartbeat** - App liveness signal. It says the process is alive and does not run Clara.

**Autonomy** - Device-local idle loop. It wakes Clara with current context and tools so she can decide whether to act or do nothing.

**Storage** - `~/.clara/app.sqlite` is shared by the device for scheduler, queue, URL cache, and app-level state. User tasks live in `~/.clara/tasks`. User-private data is stored below `~/.clara/users/<user-id>/`.

**Scratchpad** - Profile-local temporary workspace files under `~/.clara/users/<user-id>/scratchpad`. Use it for drafts, intermediate artifacts, and task work queues, not for memories, reminders, scheduled tasks, identity, or settings.

## Directory Map

```text
clara/
  apps/
    avatar-kiosk/        kiosk renderer and expression assets
    epaper-framebuffer/  Waveshare e-paper framebuffer adapter
    epaper-renderer/     HTML-to-e-paper renderer
    unicorn-status/      Unicorn HAT activity display
    vnc/                 Raspberry Pi VNC/noVNC helpers
  data/
    agents/       core agents
    skills/       core skills
    tasks/        core automation Markdown
  docs/           project documentation
  scripts/        maintenance and validation helpers
  src/
    lib/components/   Svelte UI components
    lib/server/       server runtime modules
    lib/types/        shared TypeScript data shapes
    routes/api/       thin HTTP/SSE API handlers
  systemd/        user service templates
```
