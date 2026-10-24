# Notifications

`notify_user` posts the supplied message to the current user’s **Notifications** conversation in the web UI. It accepts `message` only. A successful receipt includes the saved `messageId`; it confirms persistence, not that the user has read the message.

```json
{ "message": "Your image generation is ready." }
```

The conversation is visible in the ordinary chat list and supports normal replies. History is stored in the same Markdown conversation files as other chats, without a separate delivery database, per-device queue, mirror, or acknowledgement protocol. Internal autonomy and worker conversations retain their separate visibility rules.

Automation review, action and failure notices use this same conversation. Their stable deduplication keys and message IDs are saved atomically with each message; retrying the same notice does not duplicate it. User autonomy can read the five latest posted notices as context.

To start a separate replyable conversation, `create_chat` takes `title` and `message`. It saves the assistant’s opening message directly in a normal web chat. It returns `user_id` and `session_id`; the recipient is the current user, or the default user during generic autonomy. Do not also call `notify_user` for that opening.

Core activity events are distinct from user notifications. Chat and job streams remain available through the web UI. No phone notification listener or Android push delivery is part of this product.

Source: [notification channel](../src/lib/server/notifications/system-channel.ts), [tool](../src/lib/server/tools/notifications.ts), and [conversation creation](../src/lib/server/chat/start-conversation.ts).
