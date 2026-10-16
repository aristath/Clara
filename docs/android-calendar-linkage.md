# Android calendar linkage

Clara's Android calendar integration extends Clara's existing calendar. It does
not replace Clara events, turn Android into the source of truth for every
event, or migrate Clara's calendar into a phone-only store.

## Authority and ownership

Calendar access is off until the user grants Android calendar permission and
selects individual calendars. Read permission allows Clara to observe only the
selected calendars. Write permission is useful only for a selected provider
calendar that Android itself reports as writable.

Every synchronized item has a stable link record and one of two ownership
states:

- `device_only`: an Android event imported into Clara. Removing Android
  calendar data from Clara deletes this imported Clara record, but never the
  provider event.
- `linked`: a Clara event linked bidirectionally to an Android provider event.
  Removing Android calendar data deletes the link but preserves the Clara
  event.

Linkage uses provider calendar and event identifiers. Titles and times are not
used as identity, so ordinary edits do not create a second event. Provider
changes are uploaded before pending Clara writes are applied. Concurrent edits
that cannot be merged become explicit conflicts for the user to resolve.

## Data fidelity

The phone reads and writes timed and all-day events, start and end time zones,
recurrence rules and dates, detached recurrence exceptions, attendees,
reminders, availability, status, organizer data, access flags, location,
description, conferencing or other provider extended properties, and stable
provider identifiers. Unsupported or unavailable provider behavior is reported
as a failure; fields are not silently fabricated.

The native Clara editor uses Android date and time pickers and can author
all-day or timed events, zones, locations, reminders, and hourly, daily,
weekly, monthly, or yearly recurrence with intervals and either occurrence or
date bounds. Imported advanced recurrence fields and custom exception dates are
preserved until the user explicitly replaces or disables them. Provider
organizers and attendees are inspectable in Clara; attendee changes remain in
the provider's own UI because they can send invitations and are not a safe
generic metadata edit.

Android providers may attach several reminders even though Clara's own event
editor exposes one primary reminder. An unrelated Clara edit preserves the
complete provider reminder set. Changing the primary reminder deliberately
replaces that set, while choosing Off records an explicit clear; absence is not
mistaken for “leave the provider unchanged.”

Android provider observations and write results enter the encrypted local
outbox. Bounded background work and active sessions deliver that outbox to Core
through the paired Cloudflare endpoint. Calendar observers never establish their own
connection, and there is no LAN or clearnet fallback.

## Dated todos

A date gives a Clara todo a calendar projection; it does not change the todo
into an event. Core, the web interface, and the Android app render that
projection alongside events with a stable `todo:<id>` identity. Completion and
reopening still mutate the original todo, unresolved dependencies still block
completion, and undated todos remain absent from calendar views.

Dated todos are not copied into Android's calendar provider. This is deliberate:
an Android event cannot faithfully retain Clara's completion, dependency,
manual-order, and reminder semantics, and a second mutable provider
row would create duplicate ownership and reminder problems. Android surfaces
them through Clara's combined calendar, todo widget, and Clara notifications.
Core rejects attempts to create a provider-event link for a todo, so this policy
cannot silently drift into a partial one-way conversion.

## Capability management

The Phone access screen shows the effective Android grant, selected and writable
calendar count, locally mirrored calendar and link counts, Android-only versus
preserved Clara event counts, queued and terminal failures, and the last
successful collection and synchronization times.

The management workflow supports:

- changing the exact selected-calendar set;
- opening Android application settings after permission revocation;
- retrying terminal calendar mutations;
- turning linkage off while retaining the user's selection and stable Core
  links for safe recovery; and
- explicitly deleting Android-originated calendar data from Clara.

Turning linkage off cancels collected-but-unsent calendar operations, stops new
collection and provider writes, and sends an authoritative empty configuration
to Core. No Clara or Android event is deleted. Re-enabling restores the retained
selection and reconciles against current provider state.

Deleting data first stops collection, then atomically replaces pending calendar
work with a durable category purge. It clears the phone's calendar mirror and
link-delivery cache. Core deletes Android-only imported events and linkage
metadata while retaining linked Clara events as ordinary Clara events. The
operation never calls Android's calendar provider. Revoking a paired device
applies the same Core ownership policy.

If Android permission, a calendar account, or an individual calendar
disappears, Core is told that its provider calendars are unavailable while
stable links and the user's selection are retained. Granting permission or
restoring the account reconciles those links rather than matching mutable event
content or creating duplicates.

## How Clara uses the linked calendar

Use the normal [event tools](events-todos.md#exact-event-calls-for-clara) to
query, read, create, or change Clara event records. Preserve linkage and imported
recurrence metadata during edits. There is no separate model tool that grants
calendar access or selects an Android provider calendar: the user manages those
in Phone access. Reading a Clara event or accepting its edit does not prove a
pending provider write completed; use the visible linkage/conflict state when
investigating synchronization. Dated todos still use todo tools, never a new
provider-event copy.

## Verification

The implementation is covered by Kotlin unit tests, Android provider
instrumented tests, Compose interaction tests, TypeScript Core tests, and the
repository's signed Cloudflare release gate. Important Android checks include real
provider create/update/delete behavior, recurrence exceptions, permission and
configuration recovery, durable idempotency, encrypted storage, conflict
ordering, disable/re-enable semantics, failure retry, and proof that category
deletion leaves provider events untouched.

Run the local calendar-focused checks with:

```sh
cd apps/clara-app
./gradlew :system:testDebugUnitTest :ui:testDebugUnitTest
./gradlew :system:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=clara.app.system.calendar.PhoneCalendarEventsInstrumentedTest,clara.app.system.sync.MirrorDbInstrumentedTest
./gradlew :ui:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=clara.app.ui.assistant.PhoneAccessScreenInstrumentedTest
```

Core ownership and conflict behavior is covered by
`src/lib/server/phone-calendar/store.test.ts` and
`src/lib/server/phone-calendar/sync.test.ts`.
