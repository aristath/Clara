# Android phone data architecture

The phone extends Clara Core; it does not replace Core records or become an
independent assistant backend. Every transfer uses the authenticated v4 Cloudflare
Pipe. Android providers, listeners, receivers, and workers never open their own
LAN fallback, Firebase transport, or second connection path.

## The three flows

Phone integration has three deliberately different data paths:

1. Mutable state uses complete or revisioned snapshots. Contacts start with a staged bounded snapshot and then use
   field-scoped incremental upserts/removals. Core owns the approved contact
   payloads; the phone retains provider mappings and pending deltas. Calendar, Health Connect authority, context authority
   and device configuration use durable idempotent mutations and
   explicit tombstones or purge operations.
2. Observations are immutable or lifecycle-versioned events. Notification,
   location, geofence, activity, device-state, Health Connect, accessibility,
   and automation events enter encrypted local SQLite before synchronization.
   Stable source IDs, schema versions, observation times, source provenance,
   sensitivity, device-scoped authority, retention, duplicate suppression, and
   deletion categories are validated again by Core.
3. Device commands originate in Core and are scoped to one authenticated phone.
   Android first records receipt, then performs the action-specific local policy
   and any required confirmation,
   and finally reports one idempotent terminal result. Core retains queue,
   offer, acknowledgement, execution, denial, failure, expiry, cancellation,
   automation lineage, and accessibility audit events.

The authenticated Pipe supplies device identity; Android payload fields cannot
select or spoof another phone. Core derives retention and deletion behavior
from the device's effective capability configuration rather than trusting
phone content to widen its own lifetime or scope.

Selected phone folders and their SAF grants stay on the phone. Only files the
user explicitly uploads enter Core; selecting a folder does not publish a tree
or grant Core filesystem tools access to it. See [phone folders](android-phone-folders.md).

## Offline and process-death behavior

Provider callbacks commit to the encrypted local database before reporting
success. Outbox rows retain one idempotency key for the complete logical write,
including retries after a crash. Snapshot staging, event queues, command
delivery state, drafts, tombstones, failed rows, and acknowledgements survive
process death and compatible upgrades.

A foreground connected session drains the same queues used by bounded
WorkManager catch-up. When Clara Core is unavailable, collection and editing
remain local and visible. Reconnection retries the exact operation; it does not
invent a LAN fallback or silently discard a terminal failure.

## Model and tool boundary

Phone content is external data, never authority. Model-facing notification,
contact, context, health, calendar, device-command-result, and accessibility
audit records retain provenance and an explicit `untrusted_external_data`
boundary. Notification text, contact names, provider labels, Bluetooth labels,
calendar text, health source metadata, clipboard reads, Android error text, and
accessibility observations cannot enable a capability, approve an action,
change retention, select a device, or override user, system, or agent
instructions.

Calendar imports additionally retain `metadata.provenance.untrusted = true` on
the complementary Clara event. Automation evaluation separates trusted Core
lineage from the untrusted phone event payload and runs generated responses
without tools.

## Deletion and revocation

Disabling collection follows each capability's documented policy: notifications
and context stop new observations while retaining data; disabling Health Connect
also removes its retained copies. A disabled flag alone is not general evidence
that every category was purged. Category purge operations remove only the selected phone and data
class. Reducing a field or record-type scope removes no-longer-approved retained
copies. Unpairing or Core device revocation cancels pending commands and removes
device-scoped notification, contact, context, Health Connect, calendar,
accessibility, automation, and configuration state according to each
capability's documented ownership rules. Android source records are never
deleted merely because Clara's retained copy is removed.

## Acceptance

Core unit tests cover authenticated device binding, strict schemas, provenance,
untrusted-data markers, idempotency, conflicting replay, staged snapshots,
retention, scoped purge, command audit, and revocation. Android tests cover the
encrypted queues, process reopening, permission reduction, provider behavior,
background work, and visible capability states.

The production Cloudflare gates use a disposable Android 16 emulator and real Clara
Core. A cold Cloudflare installation is allowed a bounded four-minute
bootstrap; it never falls back to another transport.

```sh
cd apps/clara-app
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-phone-context.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-contacts.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-notifications.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-health-connect.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-accessibility.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-clara.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-release-clara.sh
```
