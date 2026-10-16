# Android Health Connect

Health Connect is a separately consented phone capability. Clara uses it to
answer questions, identify trends, support routines and reminders, and create
records that genuinely originate with Clara. It is not medical diagnosis,
emergency monitoring, or a replacement for Health Connect's own data and
permission management.

## Record and permission scope

Nothing is enabled by default. Under **Phone access → Health Connect**, the user
selects read and write authority independently for every supported record type.
Clara's stable Health Connect 1.1 catalog covers:

- activity and exercise, including steps, distance, calories, floors, and
  exercise sessions;
- sleep sessions and stages;
- heart rate, resting heart rate, blood pressure, blood glucose, oxygen
  saturation, respiratory rate, and temperature;
- weight, height, body fat, lean and bone mass, and basal metabolic rate;
- nutrition and hydration; and
- individually selected reproductive-health records.

Experimental medical-record APIs and feature-flagged alpha records are outside
the production contract. Android's effective grant is authoritative: a denied,
revoked, unsupported, or partially granted type remains unavailable even when
it is still present in an unfinished Clara draft.

The user also chooses a 7, 30, 90, 365, or 3,650-day import window, whether to
allow Android-supported background reads, and a retention period. History over
30 days and background collection use their own Android Health Connect grants.
When the device or provider does not support them, Clara reports the smaller
effective scope instead of claiming the requested authority.

Before saving, the app can show a representative, explicitly non-persisting
preview for the selected read types. The capability screen shows effective
per-type grants, last collection and synchronization, queued and failed work,
retention, provider availability, and direct access to Android's Health Connect
management surface.

## Reading, provenance, and trends

Android change tokens drive initial and incremental collection. Approved
records are normalized with stable record identity, type, time range, values,
data-origin package, source metadata, last-modified time, provenance, and
sensitivity. Deletions remain typed tombstones. The encrypted phone queue and
Core batch store use stable identifiers, content digests, acknowledgements,
retry, and duplicate suppression across process death and offline periods.

Core revalidates the authenticated device's current read scope before accepting
each record. Search remains bounded by record type, time, and exact data origin.
Summaries group by type and origin and preserve source attribution rather than
silently combining equivalent-looking records from different applications.
Imported records are never rewritten as Clara-owned records.

Health records and source text are provenance-labelled untrusted external data.
They cannot grant tool authority, alter consent, or override Clara's
instructions. Model-facing tools explicitly retain the non-diagnostic and
non-emergency boundary.

## Reviewed writes

Core can prepare one exact Health Connect record only when that record type has
effective write authority and Clara is the legitimate source. The Core tool and
Android parser independently validate temporal shape, required units, numeric
ranges, bounded text, enumerations, clock skew, and the absence of unexpected
fields.

The phone then shows the immutable record type, time, values, and source in a
dedicated native review. A strong biometric is mandatory. The execution
boundary rechecks the command fingerprint, expiry, pending state, effective
per-type grant, and unchanged reviewed payload before writing. Cancellation,
failed authentication, stale review context, replay, provider rejection, or
process interruption fails closed and returns an attributable terminal result.

Clara writes with a stable Health Connect client record identity and manual
entry metadata. A retried command therefore addresses the same Clara-originated
record rather than creating duplicates. Clara never edits or re-publishes a
record imported from another data origin.

## Revocation, deletion, and offline behavior

Configuration and unfinished selection drafts are Keystore-protected and are
committed locally before the UI reports success. Changes remain visible and
retryable while Clara Core is unreachable, then synchronize automatically
through the authenticated Cloudflare Pipe. Health listeners do not create their own
network connection.

Turning Health Connect off removes Clara's retained copies and stops all reads
and writes without deleting original Health Connect records. The user can also
delete selected retained types or every retained Clara copy while leaving
Android grants and originals unchanged. Permission revocation, provider update
requirements, unavailable devices, token expiry, retention pruning, application
replacement, and device revocation all have explicit reconciliation and
deletion behavior.

## Exact tools for Clara

Write/action tools below normally return an async Clara job receipt first.
The described record/command fields are in the executed result. Follow
[phone job and command IDs](android-access.md#how-clara-selects-and-uses-a-phone)
to inspect the accepted job and then the actual phone outcome; reads default
to wait. Do not confuse these two identifiers or repeat an accepted action.

Discover `phone_health_access` and call it with optional numeric `device_id`.
Use `data.record_types` to find exact type IDs, temporal shape, and currently
mirrored read/write flags. These flags do not override Android's execution-time
checks. The tool inspects access; it cannot grant it.

`phone_health_search` and `phone_health_summary` accept optional `device_id`,
`record_types` (nonempty array of approved IDs), ISO `since`/`until` with `Z` or
an explicit offset, and `origin` (exact Android package). Search additionally
accepts `limit` (1–500, default 100), returning `data.records` with source and
timestamps. No cursor is exposed; narrow time/type/origin for a complete query.
Summary preserves type/origin groups; do not sum duplicate sources as independent
measurements. Omitted record types means the approved read types.

`phone_health_record` requires `record_type` and `values`. Instant types require
`time`; interval/series types require `start_time` and `end_time`. These are ISO
strings with `Z` or numeric offset, not event date-part objects. Discover its
schema for the exact canonical `values` fields and units of the selected type;
for example hydration uses `liters`, mass uses `kilograms`, and blood pressure
uses `systolicMmHg`/`diastolicMmHg`. Do not invent units, infer consent, or
re-publish imported records as Clara-originated observations.

This write's command is returned directly as `data` (its ID is `data.id`, not
`data.command.id`). Pass that ID as `command_id` to
`phone_device_command_status`; report pending biometric review until the phone
returns its attributable terminal outcome. This differs from most direct phone
action wrappers and from notification commands.

## Verification

Core tests cover the catalog, per-device read and write scope, normalization,
source attribution, idempotent batches, typed deletions, retention, search and
source-aware summaries, record validation, device ownership, command expiry,
and authenticated results. Android unit tests cover permission derivation,
effective-scope reduction, every supported record shape and unit, hostile
payload rejection, draft persistence, and write construction.

Instrumented tests cover real Health Connect availability and permissions,
encrypted authority and draft state, collection and deletion changes,
provider-write success and rejection, process recovery, strong-biometric review
UI, stale-command refusal, category deletion, and every visible access state.
The optimized release suite additionally verifies that Phone access and the
native review activity survive R8 and remain reachable through the Cloudflare-only
paired application.
