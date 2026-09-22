# User Profiles

Clara supports local profiles under `~/.clara/users/<user-id>/`.

Shared profile registry and integration state live under `~/.clara/shared/`;

~/.clara/

`app.sqlite` is shared by the whole device. It is intended for app-level coordination such as scheduling, global queues, task run history, events, settings, and the versioned `SOUL`/`USER` identity content that need awareness of the single local GPU/LLM runtime. Device-wide user tasks live in `~/.clara/tasks`. User-private chat history, chat stream history, and settings remain under `~/.clara/users/<user-id>/`; user scratchpads live under `~/.clara/scratchpad/<user-id>`. Long-term memory is owned by the configured memory backend.

Device settings: ~/.clara/app.sqlite

User preferences: ~/.clara/users/<active-user>/settings.json

The Settings UI saves each half separately. LLM endpoint, MCP servers, memory
backend are device settings. Workspace, context size, and
memory-context preferences are user preferences.
