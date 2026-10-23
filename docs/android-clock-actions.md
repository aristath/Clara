# Android alarms and timers

Clara can create alarms and start countdown timers in the Android clock app the
user has chosen. These are phone actions, not Clara calendar events or Clara
todo reminders: Core keeps its existing calendar and todo models unchanged and
uses Android's standard clock contract only when the user asks for a device
alarm or timer.

## User flow

Conversation exposes two Core tools:

- `phone_alarm_set` accepts a phone-local 24-hour time, an optional label, and
  optional distinct repeat weekdays. With no weekdays it creates a one-time
  alarm at the next occurrence.
- `phone_timer_start` accepts a whole duration from 1 second through 24 hours
  and an optional label.

Core validates and durably queues the request for one owned, non-revoked paired
phone. The Android app receives it only through the authenticated v4 Cloudflare endpoint
Pipe. A private notification shows the exact time or duration, repeat schedule,
and label. **Cancel** records a durable denial and does nothing to the clock.
**Continue** is required for every request; there is no silent or preauthorized
clock-action mode.

After confirmation, Android invokes the selected clock app with
`AlarmClock.ACTION_SET_ALARM` or `AlarmClock.ACTION_SET_TIMER`. Clara asks the
clock app to skip its second confirmation screen because the user has already
confirmed the complete immutable request in Clara. Clara never selects a clock
package, edits the clock app's private data, or implements a competing alarm
database.

## Authority and reliability

The app declares Android's normal `com.android.alarm.permission.SET_ALARM`
permission. It does not request exact-alarm special access for these delegated
clock actions. The durable device-command record has an expiry, is de-duplicated
while pending, is bound to the paired device key, and accepts a terminal result
only from that device. Interrupted confirmations fail closed and are never
replayed as successful actions.

`phone_device_command_status` reports `pending_confirmation`, `executed`,
`denied`, `expired`, or `failed`. Executed means the selected clock app accepted
the standard Android intent. If no compatible clock app exists, Android reports
a failure to Core. Removing Clara does not delete alarms or timers already
owned by the clock app.

## Exact calls for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

Discover `phone_alarm_set` or `phone_timer_start` with `tools_list({"group":"phone"})`. Alarm
arguments require integer `hour` (0–23) and `minute` (0–59); optional `message`
is the label (up to 200 characters). Optional `repeat_days` is an array drawn
from `monday`, `tuesday`, `wednesday`, `thursday`, `friday`, `saturday`, `sunday`.
These are names, not event weekday codes or numeric calendar days. Timer
arguments require integer `seconds` (1–86400), with optional `message`.
Both accept optional numeric `device_id` from `phone_device_list`.

For example, `phone_timer_start({"device_id":7,"seconds":300,"message":"Tea"})`
requests a five-minute timer; replace 7 with the selected actual device ID.
Results contain `data.command.id`, not an event or todo ID. Follow the
[phone command workflow](android-access.md#how-clara-selects-and-uses-a-phone)
and report pending confirmation until the device returns a terminal outcome.
An automation's nested alarm request uses `minutes`/`days`, which differs from
these direct tools' `minute`/`repeat_days`.

## Verification

Core tests cover schema migration, tool discovery, device ownership, value
bounds, canonical repeat-day ordering, de-duplication, expiry, and authenticated
results. Android unit and instrumented tests cover hostile payload rejection,
exact notification content, denial, intent action and extras, permission
declaration, component neutrality, and durable outbox reporting.

The disposable-emulator release gate can exercise a real timer through the
production Cloudflare Pipe and exact signed, minified APK:

```sh
cd apps/clara-app
ANDROID_SERIAL=emulator-5554 \
CLARA_RELEASE_SMOKE_COMMAND=timer \
./scripts/test-release-clara.sh
```

That variant clears only the disposable emulator's selected clock app before
and after the test, confirms the phone notification through Android UI
automation, proves the clock app owns a live scheduled timer, verifies Core's
terminal result, and revokes the temporary paired device.

Android's alarm and timer intent contract is documented in the
[common intents guide](https://developer.android.com/guide/components/intents-common#Clock)
and the [`AlarmClock` API reference](https://developer.android.com/reference/android/provider/AlarmClock).
