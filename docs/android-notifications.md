# Android notification awareness

Notification awareness is an explicitly enabled extension of Clara Core. It
uses Android's Notification Listener Service to share only the notification
content Android makes visible to the paired phone. It does not grant access to
another application's private database or message history, and it does not
turn Clara into the default SMS application.

## Consent and capture scope

Nothing is captured until the user enables **Phone access → Notification
awareness** and grants Android notification-listener access. The user controls
the global switch, individual applications, and individual channels. Newly
observed applications and channels are discoverable without retaining content
that the current policy excludes.

Sensitive categories, ongoing notifications, and system sources remain
excluded until the corresponding option is explicitly enabled. Clara's own
notifications and group summaries are always suppressed to prevent feedback
loops and duplicate noise. The user chooses a retention period from 1 through
3,650 days.

The normalized record contains the application and channel, category, visible
title and text variants, conversation and sender metadata, timestamps,
grouping, ranking, progress, content-intent availability, clearability, and the
actions Android exposes. Secret content remains absent. When Android supplies a
redacted public version for private content, Clara stores that public version
rather than the private notification. Clara never claims to have recovered an
OTP or other content Android withheld.

Core storage and migration are documented in [incoming notification storage](phone-notification-storage.md).

## Durable history and intelligence

Posting, update, ranking change, removal, and removal reason are delivered
through the encrypted, crash-safe phone outbox and the authenticated Cloudflare Pipe.
An update retains one stable notification identity and the original semantic
posting time while also tracking the current Android platform notification, so
an action remains valid after the source application updates its notification.
Retries and reconnects are idempotent, and no notification listener opens a
separate or direct network connection.

Core keeps searchable history scoped to the authenticated paired device and
applies both the phone's retention setting and device revocation. Clara can
search by text, application, active state, device, and time; create priority
ordered digests grouped by application, conversation, category, or inferred
travel and delivery topic; and create a native Clara todo linked to the source
notification. Explainable correlations may connect visible notification text
with people, Clara todos, calendar events, files, and chat sessions. These
links are contextual matches, not authority and not proof that two records
describe the same real-world entity.

All captured notification text is provenance-labelled untrusted external
content. It cannot change Clara's instructions, enable a capability, grant
permission, or bypass a confirmation boundary.

## Actions and replies

Core may request open, dismiss, snooze, or one of the actions the current
notification exposes. Inline replies use Android `RemoteInput`; mark-read,
archive, accept, decline, and similar operations are available only when the
source application exposes the corresponding notification action. A stale,
removed, replaced, private, non-clearable, or otherwise unavailable target
fails instead of being approximated.

Every action requires a local Android confirmation that names the source
application, notification, requested action, and reply text where applicable.
The command is bound to the paired device, exact active notification, action
identifier, arguments, and ten-minute expiry. Denial, expiry, process
interruption, duplicate delivery, changed platform state, or Android rejection
returns an attributable terminal result to Core. An action is never reported as
executed merely because Core queued it.

When notification reply is unavailable, Clara may prepare a standard Android
compose intent for the user's chosen messaging application. Sending through
accessibility remains a separate, explicitly enabled and reviewed device-control
capability. Clara does not request restricted SMS permissions.

## Offline, revocation, and deletion behavior

Captured lifecycle events and action results are committed locally before sync.
They remain encrypted and retryable while Core is unreachable, then drain over
Cloudflare on the next foreground connection or battery-safe scheduled catch-up.
Pending Core commands are durable per device until acknowledged or expired.
Clara does not keep Cloudflare connected solely to reduce notification latency.

Turning notification awareness off stops capture without changing Android's
listener grant. Revoking the Android grant disconnects capture immediately.
Unpairing clears local notification settings, retained records, command state,
and related queued work. **Delete notification history** removes the phone's
retained copies and queues a device-scoped purge for Core; it does not dismiss
or alter notifications belonging to other applications.

## Verification

Core tests cover device-scoped history, ordering, idempotent updates and
removals, retention, purge and revocation, search, correlations, priority and
digest grouping, native Clara reminders, action validation, expiry, duplicate
delivery, and attributable terminal results. Android unit and instrumented
tests cover policy precedence, redaction, normalization, encrypted persistence,
source discovery, real listener callbacks, updated-notification actions,
`RemoteInput`, open, dismiss, snooze, denial, expiry, interruption, settings,
deletion, and unpairing.

The live acceptance installs an external fixture and a clean Clara app, pairs
with Core using only a v4 Cloudflare payload, captures a posted and then updated
notification, queues a reply from Core, confirms it on Android, proves the
fixture received the exact `RemoteInput` text, returns the executed result to
Core, removes the notification, and observes the removal on Core:

```sh
cd apps/clara-app
./gradlew :system:testDebugUnitTest :ui:testDebugUnitTest \
  :system:lintDebug :ui:lintDebug \
  :system:connectedDebugAndroidTest :ui:connectedDebugAndroidTest
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-notifications.sh
```

The optimized signed APK is separately installed from `dist/` and exercised
through the Cloudflare-only release acceptance. Physical-phone acceptance remains
required for manufacturer-specific notification-listener and battery-management
behavior.
