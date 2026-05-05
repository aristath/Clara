# User Profiles

The assistant supports local profiles under `~/.assistant/users/<user-id>/`.

Shared configuration lives under `~/.assistant/shared/`; profile data lives under each user directory:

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
      openmemory.sqlite
    user-2/
      settings.json
      .sessions.sqlite
      assets/
      identity/
      openmemory.sqlite
```

`app.sqlite` is shared by the whole device. It is intended for app-level coordination such as scheduling, global queues, and settings that need awareness of the single local GPU/LLM runtime. Device-wide user tasks live in `~/.assistant/tasks`, and user pipelines live in `~/.assistant/pipelines`. User-private chat history, run history, memory, and scratchpad data remain under `~/.assistant/users/<user-id>/`.

Effective settings are deep-merged in this order:

```text
repo settings.json
~/.assistant/shared/settings.json
~/.assistant/users/<active-user>/settings.json
```

New saves from the Settings UI write to the active user’s `settings.json`.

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
