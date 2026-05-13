# Telegram Remote Bridge

The assistant can run a single Telegram bridge for remote access. It uses Bot API long polling, keeps the bridge local to the assistant process, and stores its secrets outside the UI settings file.

## Config

Create `~/.clara/shared/telegram.json`:

The bridge calls `deleteWebhook` before polling and persists the last processed update in `~/.clara/shared/telegram-state.json`, so service restarts do not replay old messages.
