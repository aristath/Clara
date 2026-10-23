# Clara notifications

Core notifications, phone notification awareness, and activity heartbeats are
separate flows. [notifications](../src/lib/server/notifications) owns Core alerts,
per-user history, chat mirroring, and paired-device delivery.

## Core alerts and delivery

`notify_user` creates a native alert for paired devices and records user-scoped
history. Completed normal chat runs can also create completion notifications.
A reserved system-notifications session presents proactive content without
counting it as ordinary chat idle activity or recursively generating completion
alerts. Internal autonomy sessions are excluded from automatic chat-completion
notifications; autonomy can explicitly notify when useful.

Delivery is durable per device. Pipe snapshots carry unacknowledged alerts,
Android posts them locally, and `notification.ack` acknowledges the exact device's
receipt. Another paired device retains its own delivery until it acknowledges.
Pending deliveries expire after seven days. A disconnected phone catches up on
its next foreground connection or bounded WorkManager run.

Android inline Reply, todo Done, and Snooze commit local work before cancelling
the source alert. Runtime permission, notification channel, and background limits
remain Android-owned. Opt-in local event/todo reminders do not require continuous
Cloudflare connectivity. See [Android setup](../apps/clara-app/README.md).

## Using `notify_user`

To start a replyable conversation, use `create_chat` with a `title`, opening
`message`, and optional `silent` flag instead. It saves a normal chat and queues
a notification linked to it. Generic autonomy targets the configured default
user; user autonomy targets its own user. Do not also send a separate alert for
the same opening. See [autonomy](autonomy.md#starting-a-conversation-with-my-human).

`notify_user` defaults to async. To receive the completed queue receipt in the
same call, add `"_execution":{"mode":"wait"}`. Otherwise its first response
contains `data.job_id`; wait/inspect that Clara job as described in
[tool jobs](tool-jobs.md). `data.notificationId` below is in the completed
result. Neither a job acknowledgement nor a queue ID proves phone delivery.

Discover `notify_user` with `tools_list({"group":"notifications"})`, then call it with a nonempty `message`
and optional `silent` boolean (default false), for example:

```json
{ "message": "Your image generation is ready.", "silent": true }
```

This is an outgoing alert for the current user, not a tool to read phone
notifications or message another user. It accepts neither a device ID nor a
scheduled delivery time. `silent:true` requests silent delivery; Android still
controls posting according to permission/channel settings. The result includes
`data.notificationId`, a numeric queue ID. It does not indicate that the user
read it. The message also appears in the system-notifications conversation.

Every call creates a new proactive notification. Do not repeat a successful call
to check delivery. For a future reminder use an [automation](automations.md);
creating a memory or adding a timestamp to the message does not schedule it.

## Phone notification awareness

[Android notification awareness](android-notifications.md) captures only separately
consented Android-visible content and sends lifecycle observations to Core.
It does not read another app's private message database. Its Core search/digest,
reminder correlations, and reviewed action tools are independent of Core alert
delivery. [Phone data architecture](android-phone-data-architecture.md) describes
scope, provenance, retention, purge, and command audit.

## Diagnostics

A queued alert proves only that Core accepted it. Verify the device delivery/
acknowledgement and Android permission/channel state when investigating missing
alerts. Foreground Pipe and background WorkManager have different timing contracts;
historical emulator acceptance does not prove current physical-phone delivery.
See [operations](operations.md) and [Android traceability](android-goals-traceability.md).
