# Telegram Remote Bridge

The assistant can run a single Telegram bridge for remote access. It uses Bot API long polling, keeps the bridge local to the assistant process, and stores its secrets outside the UI settings file.

## Config

Create `~/.assistant/shared/telegram.json`:

```json
{
  "enabled": true,
  "botToken": "123456:bot-token",
  "users": {
    "123456789": {
      "userId": "user-1",
      "chatId": "123456789"
    }
  },
  "pairingCode": "YOUR_PAIRING_CODE",
  "sessionName": "Remote",
  "autoRespond": true,
  "assistantBaseUrl": "http://127.0.0.1:3000"
}
```

Each Telegram sender ID is routed to a local assistant profile. Unknown users can pair with `/pair <profile> <code>` when `pairingCode` is configured.

## Behavior

- Incoming messages are appended to the `Remote` chat session.
- When `autoRespond` is true, the bridge asks `/api/chat` to continue that session and sends the final visible answer back to Telegram.
- `/status` reports bridge configuration without secrets.
- `/stop` cancels the active Remote chat run.
- `notify_user` lets chat and workflow runs send a Telegram notification.

The bridge calls `deleteWebhook` before polling and persists the last processed update in `~/.assistant/shared/telegram-state.json`, so service restarts do not replay old messages.
