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
    ari/
      settings.json
      .sessions.sqlite
      assets/
      identity/
      openmemory.sqlite
    dafni/
      settings.json
      .sessions.sqlite
      assets/
      identity/
      openmemory.sqlite
```

`app.sqlite` is shared by the whole device. It is intended for app-level coordination such as workflow scheduling, global queues, and settings that need awareness of the single local GPU/LLM runtime. User-private chat history, run history, memory, and scratchpad data remain under `~/.assistant/users/<user-id>/`.

Effective settings are deep-merged in this order:

```text
repo settings.json
~/.assistant/settings.json              # legacy compatibility only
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
    "8476036653": {
      "userId": "ari",
      "chatId": "8476036653"
    }
  }
}
```

To pair a new Telegram sender, set `pairingCode` in `shared/telegram.json` and send this to the bot:

```text
/pair dafni A42LAW7V
```

The migration helper moves the old single-user data into a primary profile:

```bash
node scripts/migrate-user-profiles.mjs --primary ari --user dafni
```
