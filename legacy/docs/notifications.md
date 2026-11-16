# Notifications

`notify_user` posts the supplied message to the current user’s **Notifications** conversation in the web UI. It accepts `message` only. A successful receipt includes the saved `messageId`; it confirms persistence, not that the user has read the message.

```json
{ "message": "Your image generation is ready." }
```

The conversation is visible in the ordinary chat list and supports normal replies. History is stored in the same Markdown conversation files as other chats. Internal autonomy and worker conversations retain their separate visibility rules.

Automation review, action and failure notices use this same conversation. Their stable deduplication keys and message IDs are saved atomically with each message; retrying the same notice does not duplicate it. User autonomy can read the five latest posted notices as context.

To start a separate replyable conversation, `create_chat` takes `title` and `message`. It saves the assistant’s opening message directly in a normal web chat. It returns `user_id` and `session_id`; the recipient is the current user, or the default user during generic autonomy. Do not also call `notify_user` for that opening.

## Android and browser push

In **Connect**, enable **Notifications on this device** and allow the operating system or browser permission. Android requires the current APK and Google Play services. Browsers require HTTPS (or localhost), service workers, and the Push API. Each device opts in independently; disabling notifications affects that installation. A force-stopped Android app resumes delivery after it is opened again.

In the native chat UI, the same controls are under **⋮ → Chat settings → Notifications on this device**. It uses the existing Android bridge when available, otherwise the shared browser registration and binding checks. The native worker controls `/chat` and notification taps open its saved Notifications conversation. Existing Android `/app/chat` links redirect to the native chat while preserving the selected conversation.

Firebase Cloud Messaging transports a generic alert, “You have a new notification in Clara.” Message text remains on Core. Tapping the alert opens the saved Notifications conversation. This covers `notify_user` and automation notices; ordinary chat replies and Core activity events do not generate push alerts.

Core stores installation IDs and delivery cursors in each profile's private `push.json`. New subscriptions start at the current history. Existing subscriptions resume pending messages after a restart or network failure; transient failures retry with backoff. Invalid Firebase registrations are removed. A successful Firebase send means acceptance by FCM, not confirmation that the device displayed or read the alert. Stable notification tags replace duplicate alerts after an ambiguous send or interrupted cursor write.

Android registration uses the existing signed pairing flow and durable WorkManager retries, without a persistent connection to Clara. Logout, unpairing, revocation, and re-pairing invalidate its server binding. Browser registrations renew on open, focus, and reconnection after permission has already been granted. Browser workers verify their current authenticated session before displaying a push, so expired sessions and profile changes cannot display another session's alerts.

The existing Go conversations owner publishes notifications and their deduplication
keys together, and owns subscription registration, authorization decisions,
delivery selection, acknowledgements, retry bookkeeping, and the delivery worker.
It reads current profiles and device bindings through the Go authentication owner,
uses shared storage for `push.json`, and sends through the FCM HTTP v1 API with
Google’s OAuth library. Go Core owns HTTP/cookie integration, logout cleanup and delivery supervision.
The remaining execution host announces startup/drain and publishes live activity;
it retains opaque native checkpoints across Go replacement without supervising delivery.

An accepted provider result waits for local cursor publication to recover without
repeating the send. Profiles deliver independently, so one profile waiting for
repair does not stop healthy profiles. Damaged subscription entries are preserved
and skipped while healthy entries continue. Missing previously observed storage
requires restoration; it is never treated as an empty registry.

Copy `.env.example` to a root `.env` and fill in your own Firebase project's values. Build scripts read `.env` directly; Core reads the generated `data/firebase.json`. Web builds generate `data/firebase.json`; Android's Google Services tasks generate `apps/clara-app/app/google-services.json`. Run `npm run firebase:configure` before using the Firebase CLI to generate `.firebaserc`. These generated files and `.env` are gitignored. Android builds also need Node 24 or newer. Rebuild the web app or APK after changing its Firebase values. Without web configuration, Clara remains usable with browser push disabled.

The FCM sending credential stays outside Git at `~/.config/clara/firebase-service-account.json`, on each Core host, with private file permissions. Its project must match `.env`. Only client configuration is embedded in the browser build and APK; the service-account private key is never included. No Analytics SDK or database is required.

Source: [native delivery worker](../packages/conversations/notification_runtime.go), [FCM transport](../packages/conversations/notification_firebase.go), [notification channel](../packages/conversations/notifications.go), [notification application](../packages/core/domains/notifications.go), [tool](../packages/core/domains/tool_notification.go), and [conversation creation](../packages/conversations/tool_create.go). Firebase setup follows the official [Android](https://firebase.google.com/docs/cloud-messaging/android/get-started) and [web](https://firebase.google.com/docs/cloud-messaging/web/get-started) guides.
