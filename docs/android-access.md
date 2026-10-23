# Android access and integration

This is an implementation reference for the native Android 16/API 36 app.
Use the [build guide](../apps/clara-app/README.md) for the five Gradle modules
and release gates, and the [product contract](../apps/clara-app/PRODUCT.md) for requirements.
The [system manifest](../apps/clara-app/system/src/main/AndroidManifest.xml) and
[UI manifest](../apps/clara-app/ui/src/main/AndroidManifest.xml) own declarations.
A declaration does not mean the user granted access or enabled collection.

## Capability authority

Phone access is controlled by explicit category/field scopes, runtime permissions,
system settings, and action-specific review. Effective state is recomputed when
permissions/services change. Disabling collection and deleting retained data
are separate actions. The box binds every phone record/command to the authenticated
device; external content cannot widen authority. See [phone data architecture](android-phone-data-architecture.md).

- Calendar: `READ_CALENDAR`/`WRITE_CALENDAR`, governed provider linkage and conflicts.
  [Calendar guide](android-calendar-linkage.md).
- Contacts: selected-contact delegated picker or approved broad `READ_CONTACTS`;
  provider create/edit/delete additionally requires `WRITE_CONTACTS` and enabled sync.
  [Contacts guide](android-contacts.md).
- Location: coarse/fine, optional background scope, activity recognition, and
  usage access for explicitly enabled context. [Context guide](android-phone-context.md).
- Notifications: posting permission plus a separately enabled Notification Listener
  for approved awareness/actions. [Notifications guide](android-notifications.md).
- Recording: `RECORD_AUDIO`, microphone foreground service, explicit recording
  and review; live assistant speech and complete recordings use distinct paths.
  [Voice notes](android-voice-notes.md), [meetings](android-meeting-recording.md),
  and [assistant](android-assistant.md).
- Camera/files/screen: camera permission for capture, delegated media/document
  pickers and persisted selected SAF trees, per-session MediaProjection consent.
  [Capture](android-capture.md), [attachments](android-attachments.md),
  [folders](android-phone-folders.md), [screen recording](android-screen-recording.md).
- Health Connect: individually declared/approved read and write types, separate
  history/background scopes, and biometric write review. [Health](android-health-connect.md).
- Calling/messaging: native compose/dial handoff and reviewed direct calls with
  `CALL_PHONE`. No SMS or call-log permissions, replacement dialer, or message
  database access. [Communication](android-communication.md).
- Accessibility: user-enabled service plus app/operation policies, bounded
  workflows, review, and visible stop control. [Device control](android-device-control.md).
- Reminders: `SCHEDULE_EXACT_ALARM` special access, restore receivers,
  notifications, and bounded background catch-up. [Clock](android-clock-actions.md)
  and [automations](android-automations.md).

## Connection and background execution

All synchronization uses the configured v4 Cloudflare WebSocket Pipe. TLS
terminates at Cloudflare; current Android does not validate a box certificate
inside that WebSocket. See the [trust boundary](pipe.md#connection-and-trust-boundary).
There is no Firebase/FCM, Tor/DHT discovery, or LAN fallback in the current app path.

The live DataSyncService uses the `remoteMessaging` foreground-service type.
Bounded WorkManager catch-up runs separately; microphone and MediaProjection
services declare their own types. Assistant roles, notification access, usage
access, accessibility, exact alarms, background location, and Health Connect
have distinct authority checks rather than one blanket permission.

## How Clara selects and uses a phone

Most phone mutations default to async. The first acknowledgement contains
`data.job_id`, a Clara tool job ID. Read it with `tool_job_status` and inspect
`data.result` once execution has produced a result; the domain fields described
below are inside that result. A queued job may not yet have a phone command.
For tracked phone actions the job can stay pending until the phone responds.
A pending job's saved result can still contain its command's admission snapshot.
A terminal tracked result includes `data.outcomes` and, for one command, its
updated `data.command`. Use the command-status tool for a fresh command read. See [tool jobs](tool-jobs.md).

An explicit `"_execution":{"mode":"wait"}` waits for that tool job rather than
returning its initial receipt; it can include the time awaiting phone review.
Reads default to wait. Domain admission and phone execution are still separate:
some tools finish once a command is queued, so inspect its actual command status.
Never pass a Clara job ID to a phone command-status tool.

Discover `phone_device_list` with `tools_list({"group":"phone"})`, then call it with `{}`. Read
`data.devices` and use the returned numeric `id` as `device_id` for phone tools.
Omitting `device_id` works only when the device can be selected unambiguously;
with multiple active phones, pass the intended one. A paired device's presence
and `last_seen` do not prove it is currently online or has granted a capability.

Discover the specific action tool and read its exact schema before calling it.
Most direct action tools return `data.command.id` and a pending status. Inspect
with `phone_device_command_status({"command_id":"<returned command ID>"})`;
read `data.command.status`, `result`, and `error` when present. Do not repeat an
accepted action to check progress. Notification actions use their separate
`phone_notification_command_status` tool. A Clara tool-job ID is not a phone
command ID. Each capability guide below identifies its tools and scope.

Permissions, assistant selection, capture, and phone-folder grants described
here are user-operated Android settings/UI flows. There is no tool to grant
these permissions remotely or start a microphone/screen capture silently.

## Verification limits

Permissions and provider behavior have source tests and dedicated live gate
scripts. Follow the [Android verification guide](../apps/clara-app/README.md)
and [historical acceptance ledger](android-goals-traceability.md). A past emulator
gate does not prove current physical-phone battery/OEM behavior. Native libraries
must pass the release's 16 KiB page/alignment checks.
