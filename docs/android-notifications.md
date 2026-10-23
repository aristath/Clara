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

## Exact tools for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

Discover these tools with `tools_list({"group":"phone"})`. `phone_notification_search` accepts
optional `device_id`, `query`, `package_name`, `active`, ISO `since`/`until`, and
`limit` (1–100, default 25). Omitted `active` includes active and removed records.
Results are `data.notifications` with stable `id`, `device_id`, exposed actions,
and provenance. Without a device filter, search can include multiple owned
phones; preserve the selected record's device when acting. Bounds filter the
notification's update time, not its original posting time.

`phone_notification_digest` uses the same filters, defaults to active only,
and adds `group_by` (`app`, `conversation`, `category`, `topic`, default app).
Read `data.digest`. These tools expose no cursor: narrow filters if the limit
prevents complete coverage.

`phone_notification_remind` requires `notification_id` and `due_at` with
`year`, `month`, `day`, optional hour/minute/second. Optional `title`, `notes`,
and `device_id` refine the linked todo. This particular tool's `due_at` schema
does not accept `timeZone`. It returns `data.item`, a native todo; it does not
snooze or dismiss the source notification or prove reminder delivery.

`phone_notification_action` requires `notification_id` and `action` (`open`,
`dismiss`, `snooze`, `invoke`), with optional `device_id`. `snooze` uses
`snooze_ms` (60000–604800000). `invoke` requires an exact returned `action_id`;
`input_text` is reply text only for an action exposing free-form RemoteInput.
Do not guess an action ID or use `action:"reply"`.

Action admission returns `data.command_id`, `status`, and `expires_at`.
Inspect it with `phone_notification_command_status({"command_id":"<returned ID>"})`,
whose result is `data.command`. It is not a `phone_device_command_status` ID.
Do not repeat an accepted action while awaiting on-phone confirmation.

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

The Core verifier reads committed notification files and requests its reply through
an ephemeral caller-scoped playbook using the normal API. The Playbooks permission
profile must permit `phone_notification_action`. It never inserts SQL commands or
opens a second file-store writer; its temporary playbook definition is cleaned up.

The optimized signed APK is separately installed from `dist/` and exercised
through the Cloudflare-only release acceptance. Physical-phone acceptance remains
required for manufacturer-specific notification-listener and battery-management
behavior.

## Core storage and migration

Captured Android notifications belong to each user's server-owned
`phone-notifications/` directory. Clara's outgoing `notifications/` queue remains
separate. Android's notification listener, encrypted outbox, local storage,
confirmation UI and platform actions are unchanged.

### Records and queries

A small `catalog.json` records known devices. Each safely hashed device directory
contains preferences, collection counts, and independently addressable `items/`,
`events/` and `commands/` records. Records are distributed across ID-hash folders;
there is no growing history document or flat directory of every notification.

Each record has small `meta.json` and `body.json` copies. Notification metadata
contains the searchable text and filter/order fields. Full snapshots, lifecycle
payloads, command reply text and command results remain in bodies. Search filters
and ranks metadata before opening only returned snapshots. Pending-command polling
opens the relevant command and notification bodies. Derived indexes are maintained
in memory as changes commit and rebuilt from authoritative files after restart.

Notification identities, original posting time, current platform-target payload,
removal details and lifecycle ordering are preserved. SQLite's ASCII case folding
for literal text searches and existing filter/limit semantics remain unchanged.
Internal insertion order preserves stable ordering for equal timestamps.

A separate allocation record preserves the lifecycle event high-water mark,
including IDs whose old rows were already pruned. Reservations can leave harmless
gaps after interruption; accepted IDs are never reused.

### Durability and privacy

The supported deployment is one Core writer in the same Linux PID namespace.
Writer ownership records PID and process-start identity; a second live writer is
rejected and a dead owner is reclaimed. Stores resolve the explicit/current user.
No browser storage or notification SQL fallback is involved.

Checksummed primary and `.bak` copies use the existing atomic-write helpers.
Short-lived redo records retain previous readable values while multi-record
changes are being saved. A committed phase precedes cleanup. Restart recovers
pending work; temporary failures retry after three seconds while retaining the
original operation and result. Known pending work on one device does not prevent
unrelated device changes. Unknown damaged recovery identities defer unsafe work;
other users remain independent.

Per-device counts detect missing record directories, and the device catalog
prevents a missing device directory from becoming empty history. Unreadable
payloads remain errors until a valid copy or recovery operation restores them.
Command save, completion, expiry and cancellation publish `phoneCommands` sync
hints after durable commit. A failed read never publishes an empty command list.

Pipe writes commit their original acknowledgement with the file mutation before
saving the existing SQL write receipt. Replays recover the file result after a SQL
receipt failure instead of appending another lifecycle event or repeating a
removal. Historical SQL pending receipts without file proof remain uncertain and
retryable.

A notification-history purge commits a cleanup receipt first. Automation cleanup
then saves its own original result before the notification receipt is finalized.
Restart and replay finish that work without losing the original deletion counts.
General phone commands, unrelated audit and SQL receipt storage keep their owners.

Existing retention removes inactive notifications outside the configured period;
active notifications remain available. Deleting a notification also deletes its
lifecycle records and associated notification actions. Privacy cleanup retires
primary, backup and damaged content, and clears the derived index entries.
Device revocation saves an intent before changing the paired-device registry;
background recovery purges only after registry revocation is proven. Other
phones' histories and pending confirmations remain intact.

Action requests retain existing validation, exact target/arguments, local
confirmation, deduplication and expiry. Core never treats a queued action as
executed. Android still validates the current platform target before execution.
Pending decisions survive a normal Core restart.

### Migration

Use the deployment-supported Node runtime and installed dependencies:

```sh
node scripts/migrate-phone-notifications.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-phone-notifications.mjs --root /path/to/clara-data
node scripts/migrate-phone-notifications.mjs --root /path/to/clara-data --verify
```

All real user directories are discovered, including retained/internal users. The
migration copies database/WAL/SHM files privately with stable source signatures;
SQLite opens only those private copies. The four source tables and event sequence
are preserved without pruning or changing original data. Orphans, inconsistent
identities, incomplete schemas and unexpectedly missing sources are reported.

Every source and destination is preflighted before any user is published. Matching
interrupted migrations can resume. Conflicting, damaged or newer destinations are
preserved for reconciliation. Both record copies verify before initialization is
published. `--verify` validates the initial cutover; it must not overwrite current
runtime files from their now-stale SQL backup.

### Deployment and rollback

Rehearse against a consistent production backup on the workstation. Preserve the
old revision/build, web assets, effective service configuration, source DB/WAL/SHM,
existing destinations and migration reports. Install a temporary boot-deployment
hold before pushing a revision that requires migration.

Wait for actual active chats, jobs, playbooks and automation execution to finish.
Keep pending phone confirmations and long-lived decisions. Stop relevant writers,
take the final backup and source hashes after shutdown, build the pushed revision,
run migration and verification, and compare original source bytes before restart.

Remove the temporary hold and start Core. Perform one focused read-only check of
revision, health, notification storage and read contracts, phone sync, tool
registration and served assets. Keep provider actions and mutation/recovery
qualification offline. Once Core is running, unrelated phone SQLite writes may
change database bytes; compare the legacy notification-domain rows and sequence.

Before new file writes, rollback can restore the old build/revision and service
configuration while preserving the destination for diagnosis. After new file
writes, SQL is stale: stop writers and reconcile notification history, action
outcomes, settings and privacy cleanup before restoring old authority. Never
silently replace newer file state with the old database.
