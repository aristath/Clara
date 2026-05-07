# Assistant Documentation

This app is a local personal-infrastructure runtime with chat, scheduled automation, MCP tools, and profile-local storage.

## Quick Links

- [Architecture](architecture.md) - Runtime boundaries, persistence, and module map
- [Architecture Reset](architecture-reset.md) - Target architecture for trustworthy personal infrastructure
- [Configuration](configuration.md) - Settings merge order, MCP servers, and profile paths
- [Tasks and Pipelines](pipelines.md) - Current implementation notes for legacy reusable tasks and pipeline execution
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

**Tasks** - The target automation concept. A task is a self-contained Markdown automation with metadata, schedule, inputs, and steps. The current implementation still calls these pipelines while the architecture is being cleaned up.

**Legacy reusable tasks** - The current implementation still has reusable step-level task definitions referenced by pipelines. These are transitional and should be folded into the self-contained task Markdown files.

**Pipelines** - The current implementation name for scheduled automation. This concept should be renamed/rebranded to tasks.

**Tools** - Built-in tools and MCP tools exposed to the model as OpenAI-compatible function definitions. `read_url` provides a global cached URL markdown+summary layer. Extra context tools such as `run_pipeline`, `enqueue_pipeline`, `spawn_agent`, and `use_skill` appear only when the execution context provides them.

**Storage** - `~/.assistant/app.sqlite` is shared by the device for scheduler, queue, URL cache, and app-level state. Current user task definitions live in `~/.assistant/tasks`; current user pipelines live in `~/.assistant/pipelines`. In the target architecture, scheduled automation should be represented as tasks. User-private data is stored below `~/.assistant/users/<user-id>/`.

**Scratchpad** - Profile-local durable files under `~/.assistant/users/<user-id>/scratchpad`. Current pipelines use `pipelines/<pipeline-id>/...` paths for artifacts and queue files; target tasks should use the equivalent task namespace after the rename.

## Directory Map

```text
assistant/
  data/
    agents/       core agents
    skills/       core skills
    tasks/        current legacy step-task Markdown
    pipelines/    current pipeline Markdown; target automation-task Markdown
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
