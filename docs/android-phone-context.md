# Android phone context

Clara can use selected phone context as a sensor extension of Clara Core. The
capability is off by default and is managed under **Phone access**. Collection
is independent from the transport: Android listeners and providers write to an
encrypted local queue, and bounded synchronization later carries approved
observations through the authenticated Cloudflare Pipe. No context source opens a LAN,
Firebase, or permanent background connection.

## Authority and collection

The user selects each authority independently:

- Location can remain off, be available only for explicit current-location
  requests, or run in the background. Approximate and precise location are
  separate choices. Clara requests Android permissions in the required order
  and never treats an approximate grant as precise authority.
- Activity recognition reports Android-supported transitions for stationary,
  walking, running, cycling, and driving. It does not infer an unsupported
  activity or claim continuous tracking.
- Device state includes battery level, charging and power-save state, network
  type and validation, and headset state. It contains no Wi-Fi credentials,
  browsing history, or alternate Clara transport endpoint.
- Bluetooth context is subordinate to device-state access. Only devices the
  user explicitly approves are reported; the phone retains a SHA-256 identity
  and display label rather than sending the hardware address to Core.

Background sampling is selectable at 15, 30, 60, 180, or 360 minutes. Android's
WorkManager owns that cadence, while activity transitions, charging changes,
approved Bluetooth connection changes, and geofences use Android-managed event
delivery. Clara avoids continuous high-accuracy polling.

An explicit request for current location first uses a recent approved reading.
When that reading is stale, Core queues a bounded device command for the paired
phone. A visible app can satisfy it immediately; background collection requires
the corresponding Android grant. If neither is possible, the request remains
pending or reports the actual permission or availability failure rather than
returning stale data as current.

## Named places and navigation

Named places have stable UUIDs, a name, coordinates, radius, and enabled state.
They are editable in Phone access and through governed Core tools. Background
geofences require precise background-location authority and report enter, exit,
and dwell transitions. Removing a place removes its geofence definition; it
does not delete an unrelated Clara calendar event, todo, contact, or memory.

Navigation is a separate phone action. Clara prepares one exact coordinate or
query and hands it to the user's chosen mapping application only after local
confirmation. Context access never grants Clara permission to select a mapping
application, accept terms, or operate that application silently.

## Data, privacy, and recovery

Every observation contains a stable UUID, schema version, Android source,
observation time, provenance, sensitivity class, kind, and validated payload.
Core revalidates the configured device scope, provenance, precision, ranges,
and approved Bluetooth identities before accepting it. Replayed identifiers
are idempotent only when their content is identical; conflicting content is
rejected.

The capability screen shows effective Android authority, last collection and
synchronization, retained and queued records, terminal failures, sampling, and
retention without exposing raw coordinates on the main app surface. A preview
is explicitly non-persisting. Configuration drafts and named-place drafts are
Keystore-protected and survive recreation until saved or deliberately
discarded.

Turning the capability off stops subscriptions and sampling but keeps recovery
state. Category deletion separately removes location, activity, device-state,
or all retained observations from the phone and Core. Unpairing releases local
authority and deletes the device's Core preferences, places, and observations.
Permission denial, restricted settings, revocation, reboot, application
replacement, expired observations, and provider failure remain visible and can
be repaired without silently widening access.

Phone context is framed to the model as provenance-labelled untrusted data. A
notification, place name, Bluetooth label, or location-provider string cannot
grant tool authority or override Clara's instructions.

## Exact tools for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

Discover the desired tool with `tools_list({"group":"phone"})`; optional `device_id` selects one
owned phone (required when selection is ambiguous). `phone_location_current`
accepts `max_age_minutes` (1–1440, default 15). Read `data.fresh`, `location`, and
`command`; `fresh:false` with a queued command is not a current reading. Inspect
that command through `phone_device_command_status` before claiming refreshed
location, then read location again. These calls do not enable collection.

`phone_context_history` accepts `kind` (`location`, `geofence`, `activity`,
`device_state`), ISO `since`/`until`, and `limit` (1–500, default 50); results are
`data.observations`. There is no cursor; narrow the time range when bounded
results cannot answer a complete-history question. `phone_device_context` takes
only optional `device_id` and returns latest retained `data.context`, with its
timestamps. Retained state is not necessarily live state.

`phone_place_list` returns `data.places`. `phone_place_save` requires `name`,
`latitude` (−90–90), and `longitude` (−180–180); optional `place_id` updates an
existing UUID, `radius_meters` is 50–10000 (default 150), and `enabled` defaults
true. Updates need the full desired fields; this is not a partial patch.
`phone_place_remove` requires `place_id`. Saving/removing a place does not
change Android location consent.

`phone_navigation_open` takes a destination `query` or paired `latitude` and
`longitude`, optional coordinate `label`, and `mode` (`show`, `navigate`, default
navigate). It returns `data.command` pending local confirmation; use the
[phone command workflow](android-access.md#how-clara-selects-and-uses-a-phone).
A configured place UUID is not a destination query or coordinate.

## Verification

Core tests cover per-device consent, every observation schema, precision and
provenance enforcement, range validation, duplicate suppression, retention,
category deletion, named places, fresh-location commands, device ownership,
and untrusted model context. Android unit tests cover redaction, event
normalization, permission ordering, sampling policy, and draft validation.

Instrumented tests cover encrypted persistence, process reopening, permission
revocation, previews, scoped deletion, named-place drafts, WorkManager and
Android subscription reconciliation, and the complete Phone access UI. The
live acceptance gate uses emulator-provided approximate and precise locations,
pairs normally, synchronizes through the production Cloudflare Pipe, verifies the
Core observation and tool response, and revokes only its temporary device:

```sh
cd apps/clara-app
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-phone-context.sh
```
