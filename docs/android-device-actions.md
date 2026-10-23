# Android device actions

Clara can perform bounded phone controls through Android's public APIs without
turning the app into a remote-control dashboard. The user asks Clara in
conversation; Core validates and queues one exact command for one owned paired
phone; the Android app receives it through the authenticated Cloudflare Pipe and
shows a private local confirmation before anything changes.

This guide covers reviewed public device actions. Contact provider mutations use
the separately enabled [contact synchronization](android-contacts.md) authority,
and eligible offline actions can use a fresh [automation grant](android-automations.md).
Those policies do not imply a new confirmation for every synchronized contact change.

## Supported actions

- `phone_flashlight_set` turns an available phone flashlight on or off. Clara
  prefers a rear flash and chooses only a camera Android reports as having a
  flash unit; it fails
  honestly when there is no flash, camera policy blocks access, or the camera is
  busy.
- `phone_volume_adjust` targets media, ring, notification, or alarm audio. It
  can set a whole percentage from 0 through 100, move one Android volume step,
  mute, or unmute. An exact percentage is converted within Android's reported
  minimum and maximum for that stream; Clara reports the effective percentage.
- `phone_media_control` sends play, pause, play-or-pause, next, previous, or
  stop to a currently active Android media session. An optional exact package
  selects one app; otherwise Android's highest-priority active session is used.
  Clara verifies that the session advertises the requested transport action
  before sending it.
- `phone_dnd_set` changes Clara's Do Not Disturb rule to off, priority only,
  alarms only, or total silence. Android's separate Notification Policy access
  must be granted first.

Alarms and timers remain documented separately in
[android-clock-actions.md](android-clock-actions.md). Accessibility workflows
remain a separate, more powerful capability with their own package policy,
review activity, biometric boundary, live stop control, and audit trail.

## Authority and privacy

Every direct device action uses `confirmation_policy: always`. The confirmation
notification names the exact state, stream, percentage or relative step, media
action and package, or DND mode. **Cancel** durably records denial and leaves the
phone unchanged. **Continue** consumes the immutable command exactly once.
Missing notifications, interrupted processing, expiry, duplicate delivery, or
removal by Core fail closed.

Media control does not add another broad permission: it uses the Notification
Listener access the user already grants for Notification awareness. Without
that grant, the command fails rather than falling back to accessibility or a
global media-key broadcast. Clara sees only active sessions Android exposes and
does not access a player's private queue or history.

Do Not Disturb access is visible and revocable under **Phone access → Device
actions**. On Android versions targeted by Clara, `setInterruptionFilter`
activates or deactivates an app-associated automatic rule rather than granting
Clara ownership of every global DND setting. The app never opens special-access
settings without first explaining the capability and its confirmation model.

The command queue remains per-device, expiring, de-duplicated, attributable,
and authenticated. Results return through the crash-safe outbox and Cloudflare Pipe;
no action adds a LAN, clearnet, Firebase, or hidden persistent-connection path.

## Failure behavior

- Flashlight actions fail when hardware is absent or unavailable.
- Fixed-volume devices reject volume changes. Android may require Notification
  Policy access when a ring or notification adjustment would alter DND state.
- Media actions fail when Notification awareness is off, the named app has no
  active session, or the session does not advertise the requested action.
- DND actions fail when Notification Policy access is off or unavailable to the
  current profile.
- Android exceptions are returned as terminal failures; Clara never reports
  execution merely because a command reached the phone.

## Exact calls for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

Discover the desired tool with `tools_list({"group":"phone"})`; all accept optional numeric
`device_id` selected through `phone_device_list`.

- `phone_flashlight_set`: required `enabled` boolean.
- `phone_volume_adjust`: required `stream` (`media`, `ring`, `notification`,
  `alarm`) and `action` (`set`, `raise`, `lower`, `mute`, `unmute`). For `set`
  include integer `level_percent` (0–100); omit it for relative/mute actions.
- `phone_media_control`: required `action` (`play`, `pause`, `toggle`, `next`,
  `previous`, `stop`), optional exact `package_name`. The play-or-pause token
  is `toggle`, not `play_pause`.
- `phone_dnd_set`: required `mode` (`off`, `priority`, `alarms_only`,
  `total_silence`). This is a DND mode, unrelated to playbook reasoning effort.

For example, `phone_volume_adjust({"stream":"media","action":"set","level_percent":30})`
requests phone media volume, not Clara's host speech gain. Read `data.command`,
then follow the [phone command workflow](android-access.md#how-clara-selects-and-uses-a-phone).
Queued or pending confirmation is not executed.

## Verification

Core tests cover tool discovery, model-facing descriptions, schema migration,
device ownership, normalization, bounds, package validation, de-duplication,
expiry, and authenticated terminal results. Android tests cover hostile payload
rejection, exact private confirmation content, denial, permission declarations,
flash-camera selection, volume conversion, media-action and DND mappings,
process-death recovery, and durable result reporting.

Instrumented emulator tests additionally prove that a confirmed command changes
only the requested audio stream, missing DND access fails closed, granted DND
access changes the Android interruption contract, and a package-targeted media
command reaches only the named active session callback.

The Android contracts used here are documented by the official
[`CameraManager.setTorchMode`](<https://developer.android.com/reference/android/hardware/camera2/CameraManager#setTorchMode(java.lang.String,%20boolean)>),
[`AudioManager`](https://developer.android.com/reference/android/media/AudioManager),
[`MediaSessionManager`](https://developer.android.com/reference/android/media/session/MediaSessionManager),
[`NotificationManager.setInterruptionFilter`](<https://developer.android.com/reference/android/app/NotificationManager#setInterruptionFilter(int)>),
and [Notification Policy settings](https://developer.android.com/reference/android/provider/Settings#ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)
references.
