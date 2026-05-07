# User Profiles

The assistant supports local profiles under `~/.assistant/users/<user-id>/`.

Shared profile registry and integration state live under `~/.assistant/shared/`;
profile data lives under each user directory:

```text
~/.assistant/
  app.sqlite
  shared/
    users.json
    telegram.json
  users/
    user-1/
      settings.json
      .sessions.sqlite
      assets/
      identity/
    user-2/
      settings.json
      .sessions.sqlite
      assets/
      identity/
```

`app.sqlite` is shared by the whole device. It is intended for app-level coordination such as scheduling, global queues, task run history, and settings that need awareness of the single local GPU/LLM runtime. Device-wide user tasks live in `~/.assistant/tasks`. User-private chat history, chat stream history, settings, and scratchpad data remain under `~/.assistant/users/<user-id>/`; long-term memory is owned by the configured memory backend.

Settings have two sources of truth:

```text
Device settings:  ~/.assistant/app.sqlite
User preferences: ~/.assistant/users/<active-user>/settings.json
```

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
```

To pair a new Telegram sender, set `pairingCode` in `shared/telegram.json` and send this to the bot:

```text
/pair user-2 YOUR_PAIRING_CODE
```
