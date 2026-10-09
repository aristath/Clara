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
