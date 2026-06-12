# User Profiles

Clara supports local profiles under `~/.clara/users/<user-id>/`.

Shared profile registry and integration state live under `~/.clara/shared/`;

~/.clara/

`app.sqlite` is shared by the whole device. It is intended for app-level coordination such as scheduling, global queues, task run history, events, and settings that need awareness of the single local GPU/LLM runtime. Device-wide user tasks live in `~/.clara/tasks`. User-private chat history, chat stream history, settings, and `USER.md` remain under `~/.clara/users/<user-id>/`; user scratchpads live under `~/.clara/scratchpad/<user-id>`. Shared identity lives in `~/.clara/identity`, and long-term memory is owned by the configured memory backend.

Device settings: ~/.clara/app.sqlite

User preferences: ~/.clara/users/<active-user>/settings.json

````

The Settings UI saves each half separately. LLM endpoint, MCP servers, memory
backend, and post-run hooks are device settings. Workspace, context size, and
memory-context preferences are user preferences.

Telegram is a shared bot with per-sender routing:

```json
{
  "enabled": true,
  "botToken": "...",
  "users": {
    "123456789": {
      "userId": "user-1",
      "chatId": "123456789"
    }
  }
}
````

To pair a new Telegram sender, set `pairingCode` in `shared/telegram.json` and send this to the bot:

```text
/pair user-2 YOUR_PAIRING_CODE
```
