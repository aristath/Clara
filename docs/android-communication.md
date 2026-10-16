# Android messaging and calling

Clara complements the phone's chosen messaging and calling applications. It
does not become the default SMS application or dialer, does not request SMS or
call-log access, and does not claim comprehensive message or call history.

## Messaging

Notification awareness provides conversational context only when Android makes
a notification visible. Clara can use an exposed notification action and
`RemoteInput` for an inline reply after local confirmation. This remains an
action on the current notification, not access to the source application's
private conversation store.

When no reply action is available, Core can send a durable `message_compose`
command to one authenticated paired phone. The command contains a bounded,
validated phone number and/or a draft of at most 4,000 characters. Android
shows the exact recipient and draft in a local confirmation, then uses an
unscoped standard `ACTION_SENDTO` intent with the `smsto` scheme. The user's
chosen messaging application receives an editable draft; Clara never presses
Send and never reports that a message was sent.

Sending through an accessibility workflow is a separate device-control
capability. It requires device control to be enabled, the target application to
be locally allowed, the exact workflow to be reviewed, and any send action to
receive the stronger sensitive-action confirmation.

## Calling

Core resolves contact names through Clara's separately consented contact
capability. An ambiguous contact or phone number is never guessed.

`call_prepare` presents the exact number for local confirmation and opens the
user's chosen dialer with a standard `ACTION_DIAL` intent. The user remains in
control of placing the call.

`call_place` is a distinct authority for an explicit direct-call request. It
opens a dedicated review showing the exact number, requires a fresh strong
biometric, revalidates the immutable command fingerprint and expiry, checks
Android's runtime `CALL_PHONE` permission at execution time, and only then uses
`ACTION_CALL`. A denied permission, failed biometric, stale or changed command,
process interruption, duplicate delivery, or Android rejection fails closed.
Clara does not become the dialer or replace Android's in-call user interface.

Visible incoming-call and missed-call notifications may contribute context
when the user enabled notification awareness and its policy includes them.
Clara does not request call-log permissions and does not represent those
notifications as a complete call history.

## Durability and confirmation

Core commands are device-bound, expire after one hour, and remain pending
until the phone returns an attributable executed, denied, expired, or failed
result. The encrypted Android command mirror and crash-safe result outbox
survive temporary Core unavailability and process death. Delivery and results
use only the authenticated Cloudflare Pipe.

Confirmation is committed locally before its notification is dismissed. A
replayed identifier with changed content, an expired command, or an interrupted
execution cannot silently become successful. Opening a composer or dialer is
reported precisely as a handoff; it is not reported as a sent message or
completed call.

## Exact calls for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

The actual model tools include the `phone_` prefix. Discover them with
`tool_search` and select a device using `phone_device_list` when necessary.
`phone_message_compose` accepts optional `recipient` (exact phone number),
`body` (draft up to 4000 characters), and `device_id`; contact names are not
resolved implicitly. `phone_call_prepare` and `phone_call_place` each require
`phone_number` (a number string, not a URI or display name), with optional
`device_id`. Resolve a name with `phone_contact_resolve` first and ask for a
choice when matches are ambiguous.

Results contain `data.command.id`; follow the
[phone command workflow](android-access.md#how-clara-selects-and-uses-a-phone).
For an inline notification reply use
[notification action tools](android-notifications.md), not message compose.
An email draft in the phone app uses `phone_email_compose`; actually sending
through a configured mail account uses [Himalaya](himalaya.md). These have
different arguments and delivery semantics.

## Verification

Core tests cover device selection, exact validation, hostile URI and newline
rejection, length limits, command deduplication, expiry, delivery, result
ownership, direct-call separation, and status reporting. Android tests cover
the exact standard intents, component and package neutrality, local review,
deny and approve paths, encrypted persistence, process recovery, runtime call
permission, immutable fingerprints, and the dedicated biometric call review.

The signed-release acceptance installs the optimized APK cleanly, pairs using
only a v4 Cloudflare payload, traverses the native app, receives the command from
Core through Cloudflare, confirms it through Android UI, proves that the real
destination application opened, and returns the terminal result to Core:

```sh
cd apps/clara-app
ANDROID_SERIAL=emulator-5554 ./scripts/test-release-clara.sh
ANDROID_SERIAL=emulator-5554 CLARA_RELEASE_SMOKE_COMMAND=message \
  ./scripts/test-release-clara.sh
```

The messaging gate additionally verifies the exact draft inside Android's real
messaging application. Strong-biometric direct-call acceptance must also be
exercised on the physical release phone because the disposable emulator has no
enrolled biometric.
