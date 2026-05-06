# Assistant Documentation

This app is a local assistant runtime with chat, reusable tasks, scheduled pipelines, MCP tools, and profile-local storage.

## Quick Links

- [Architecture](architecture.md) - Runtime boundaries, persistence, and module map
- [Configuration](configuration.md) - Settings merge order, MCP servers, and profile paths
- [Tasks and Pipelines](pipelines.md) - Task schema, pipeline schema, step execution, and scheduling fields
- [Chat System](chat.md) - Sessions, streaming, tools, context compaction, and memory context
- [Tools](tools.md) - Built-in tools, MCP tools, and context-only tools
- [Agents](agents.md) - Agent markdown format and subagent execution
- [Skills](skills.md) - Skill format, loading, and overlay behavior
- [Path Expansion](path-expansion.md) - `@/` and `~/` expansion rules
- [Scheduler](scheduler.md) - Cron, interval-style stale checks, queueing, and idle awareness
- [Run Logging](run-logging.md) - Filesystem logs and SSE run registry
- [Unicorn HAT](unicorn-hat.md) - Raspberry Pi LED activity daemon
- [API Reference](api.md) - Current API endpoints

## Key Concepts

**Chat** - Session-based conversations with streaming LLM responses, tool-call loops, agent selection, image assets, and optional memory context injection.

**Tasks** - Single reusable units of work. A task can be a prompt, MAGI prompt, or shell command. Tasks are referenced by pipelines instead of being copied into every automation.

**Pipelines** - Markdown chains of task steps, loops, conditions, and until blocks. Pipelines can run manually, by cron, or by stale-after policy through the device-wide scheduler.

**Tools** - Built-in tools and MCP tools exposed to the model as OpenAI-compatible function definitions. `read_url` provides a global cached URL markdown+summary layer. Extra context tools such as `run_pipeline`, `enqueue_pipeline`, `spawn_agent`, and `use_skill` appear only when the execution context provides them.

**Storage** - `~/.assistant/app.sqlite` is shared by the device for scheduler, queue, URL cache, and app-level state. User tasks live in `~/.assistant/tasks`; user pipelines live in `~/.assistant/pipelines`. User-private data is stored below `~/.assistant/users/<user-id>/`.

**Scratchpad** - Profile-local durable files under `~/.assistant/users/<user-id>/scratchpad`. Pipelines should use `pipelines/<pipeline-id>/...` paths for artifacts and queue files.

## Directory Map

```text
assistant/
  data/
    agents/       core agents
    skills/       core skills
    tasks/        core task Markdown
    pipelines/    core pipeline Markdown
  docs/           project documentation
  hardware/       optional Raspberry Pi LED daemon
  scripts/        maintenance and validation helpers
  src/
    lib/components/   Svelte UI components
    lib/server/       server runtime modules
    lib/types/        shared TypeScript data shapes
    routes/api/       thin HTTP/SSE API handlers
  systemd/        user service templates
```
