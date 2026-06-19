# Configuration

Settings control the LLM endpoint, MCP servers, profile workspace label, memory
injection, activity heartbeat interval, tool permissions, tool-intent guard,
and post-run hooks.

Clara's visible terminal status is stored in `~/.clara/app.sqlite` and updated
through the `set_status` tool. The foreground TUI reads the shared status value
alongside scheduler, calendar, todo, and system state.

## Ownership

Device settings live in `~/.clara/app.sqlite`. They include the LLM endpoint,
MCP servers, memory backend, scheduler/runtime settings, tool permissions, the
tool-intent guard, and post-run hooks.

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
| `CLARA_WEATHER_LAT`          | unset                          | Latitude used by the terminal interface weather panel                                       |
| `CLARA_WEATHER_LON`          | unset                          | Longitude used by the terminal interface weather panel                                      |
| `CLARA_WEATHER_LABEL`        | unset                          | Optional label shown before the terminal weather summary                                    |

## Tool Permissions

Tool permissions are device settings edited in Settings. They have separate
profiles for chat, tasks, and autonomy, so a tool can be available in normal
conversation without being exposed to scheduled or manual task runs.

Task prompt, MAGI, condition, and deterministic tool steps use the `tasks`
profile. Chat runs use `chat`; autonomy turns use `autonomy`.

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
`~/.clara/skills`. Local task definitions live in `~/.clara/tasks`.

Tasks, agents, and skills load from Core first, then from `~/.clara`. If the
same id exists in both places, the `~/.clara` file is the active customized
version. UI edits to Core tasks and skills write local overlay files.
