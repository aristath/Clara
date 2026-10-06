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

## Image Backend

`generate_image` and `edit_image` use the resident Qwen-Image-2.1 service via its
native asynchronous API. `IMAGEGEN_BASE_URL` defaults to `http://127.0.0.1:1234`;
on a development workstation, set it to `http://clara.local:1234`. `IMAGEGEN_MODEL`
defaults to `qwen-image-2.1-UC-Q8_0.gguf` and is checked against the backend before
each submission. `IMAGEGEN_TIMEOUT_MS` defaults to `1800000` (30 minutes including
queueing), with a maximum of one hour. HTTP requests have a 30-second timeout.
On the B60 deployment, port 1234 is the shared GPU gateway; the native image
backend is private on loopback port 1235. Overlapping image/speech submissions
return a busy response before another job is accepted.

GPU selection belongs to `qwen-image21-b60.service`, which pins its Vulkan backend
to the Intel Arc Pro B60. Clara submits one image per job and never loads a second
copy of the model or falls back to CPU/CUDA. Defaults are 1024 squared, 25 Euler
steps, guidance 3, and a random seed. Output dimensions must be multiples of 32,
256–1536 on each axis, and at most 1048576 pixels total to fit this deployment.
Reference editing preserves aspect ratio approximately, with a default maximum
edge of 1024. References must be PNG, JPEG, or WebP and at most 20 MiB.

Chat cancellation and timeouts attempt to cancel queued jobs. The backend cannot
interrupt an already running generation; the error retains the job ID and reports
that it may finish in the background. Failed submissions and polls are never
resubmitted automatically. The tools store successful PNGs as normal Clara assets.
They pass prompts directly to the backend without adding a content filter.

## Speech Backend

`speech_voices` and `generate_speech` use the Qwen3-TTS B60 service on loopback
port 8893. `TTS_BASE_URL` overrides its address; `TTS_TIMEOUT_MS` defaults to ten
minutes. Generated WAVs are attached to chat with playback controls and a
transcript. See [voice setup and tool modes](voice.md).
