# Configuration

Settings control the LLM endpoint, MCP servers, profile workspace label, memory
injection, activity heartbeat interval, tool permissions, tool-intent guard,
and the daily soul update job.

Clara's visible terminal status is stored in `~/.clara/app.sqlite` and updated
through the `set_status` tool. The foreground TUI reads the shared status value
alongside calendar, todo, and system state.

## Ownership

Device settings live in `~/.clara/app.sqlite`. They include the LLM endpoint,
MCP servers, memory backend, tool permissions, the
tool-intent guard, and soul update settings.

Each MCP server has a unique machine `name` plus optional model-facing `title`
and `description`. The title is limited to 120 characters and the description
to 500 characters; oversized values are rejected by Core and by both settings
clients. Editing either metadata field does not reconnect the MCP server.
Connection fields (`transport`, `command`, `args`, `env`, `url`, and `headers`)
remain editable and an operational change replaces only that server's pooled
connection.

User preferences live in `~/.clara/users/<user-id>/settings.json`. They include
profile-level preferences such as context size, profile workspace label, and
memory-context display settings.

`@/` path expansion does not use the profile workspace. `@/` always resolves to
`~/.clara/`; see [Path Expansion](path-expansion.md).

## Environment

| Variable                     | Default                        | Meaning                                                                                     |
| ---------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------- |
| `CLARA_SUMMARIZER_MODEL`     | `Xenova/multilingual-e5-small` | Local extractive summary embedding model                                                    |
| `CLARA_TRANSFORMERS_CACHE`   | `~/.clara/models/transformers` | Transformers.js model cache directory                                                       |
| `CLARA_AUTONOMY_INTERVAL_MS` | `300000`                       | Idle autonomy interval in milliseconds                                                      |
| `ACTIVITY_HEARTBEAT_MS`      | `1500`                         | Default activity heartbeat interval in milliseconds; editable in Settings -> Device Runtime |

## Tool Permissions

Tool permissions are device settings edited in Settings. They have separate
profiles for chat and autonomy, so a tool can be available in normal
conversation without being exposed to autonomous turns.

Chat runs use `chat`; autonomy turns use `autonomy`. Permission keys use the
exact model-facing tool name. MCP permissions therefore use canonical names
such as `mcp__search__web_search`; old raw MCP names are not aliases.

## Tool Intent Guard

The tool-intent guard is a device setting edited in Settings. It has two
newline-based phrase lists:

- User request trigger phrases add a runtime notice before the model answers
  when the latest user message appears to require tools or current external
  state.
- Assistant action-claim phrases are checked after a model turn. If the
  assistant claims external action but emitted no tool calls, Clara injects a
  corrective continuation asking the model to call the matching tool or state
  that it cannot.

## Core And Overlays

User agents and skills use shared overlay files under `~/.clara/agents` and
`~/.clara/skills`.

Agents and skills load from Core first, then from `~/.clara`. If the
same id exists in both places, the `~/.clara` file is the active customized
version. UI edits to Core agents and skills write local overlay files.
