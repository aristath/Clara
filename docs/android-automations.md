# Android automations

Clara automations connect time, Clara data, approved phone observations, and
reviewed phone actions without turning the device into an unrestricted remote
control. Rules are first-class Clara Core records and remain manageable from
the web interface and the native Android Automations surface. The phone is an
event source and, for a deliberately bounded subset, an offline executor; it is
not a second unrelated automation database.

## Rules, triggers, and actions

Each rule has a stable ID, revision, name, enabled and archived state, global or
device scope, trigger, action, authority level, cooldown, retention, creator,
and run history. Android can create, edit, archive, restore, search, and inspect
rules and decisions while offline through its durable local mirror and outbox.
Core rejects stale revisions rather than silently replacing a concurrent edit.

Supported triggers are:

- absolute or recurring time;
- Clara calendar changes and starting times;
- todo changes, completion, reopening, and due times;
- approved notification posting, update, and removal;
- named-place enter, exit, and dwell transitions;
- activity enter and exit transitions;
- charging, connectivity, and approved Health Connect changes; and
- bounded Clara lifecycle events such as a completed conversation.

Filters remain typed and bounded: calendar IDs, todo IDs and tags, notification
packages and channels, named-place IDs, activity types, network types, health
record types, lead times, and plain-text queries. External event content is
untrusted data and cannot create a new rule, widen a filter, change authority,
or invoke a different action merely by containing instruction-like text.

Actions can record the observation, show a Clara notification, create a Clara
todo, ask Clara to reason about a bounded prompt, or prepare one normalized
phone command. Template interpolation reads only bounded scalar event fields;
it never evaluates code or turns an object into executable or markup content.

## Explicit authority

Every rule chooses one of five authority levels:

1. **Observation** records that the trigger occurred.
2. **Recommendation** produces a recommendation without taking the action.
3. **Preparation** prepares an inspectable action and waits.
4. **Confirmation** requires an explicit user decision before execution.
5. **Execution** may execute only the exact action already authorized by the
   rule and the underlying Android capability.

The authority level does not override another security boundary. A rule cannot
grant notification access, location, Health Connect, Accessibility, DND,
contacts, files, or another runtime permission. Phone commands still apply
their own confirmation and biometric policies, expiry, package allowlist, and
immutable-payload checks. Changing a rule creates a new revision and
invalidates an older approval or local-execution grant.

Runs move through explicit observed, recommended, prepared,
pending-confirmation, pending-execution, executed, denied, skipped, failed, or
cancelled states. The native UI exposes open decisions and history. Approval,
denial, cancellation, duplicate delivery, expiry, cooldown, and terminal errors
are durable and attributable to the exact rule revision and trigger event.

## Offline execution

Core can delegate a narrow, device-scoped execution rule to its paired phone.
The phone may claim it only when the rule is enabled, unarchived, at execution
authority, and uses a locally observable trigger. An authenticated mirrored grant binds
the device key, rule ID and revision, normalized trigger and action, cooldown,
retention, and a canonical digest. An outbox acknowledgement alone is never
authority.

The offline action subset is intentionally limited to local Clara
notifications and the pre-authorized safe phone controls for flashlight,
volume, and active media sessions. Time, due-todo, starting-calendar,
notification, location, activity, charging, connectivity, and health triggers
can participate. Actions requiring Clara's reasoning, external application
handoffs, biometric review, fresh confirmation, or a Core-owned mutation wait
for the normal Core path.

Android schedules eligible time, todo, and calendar occurrences locally and
restores them after reboot, application replacement, date, time, and time-zone
changes. Phone event listeners enqueue exact stable event identities. Local
execution verifies the current grant digest again, enforces rule filters,
cooldown, event lineage, and deterministic run identity, and records the result
before reporting it. Core independently replays those checks before accepting
the run, making a retry idempotent and preventing a revoked or changed grant
from authorizing a later action.

## Reliability and lifecycle

Rule mutations, decisions, phone events, commands, and local-run results use
crash-safe queues with stable idempotency keys. Core evaluates authenticated
events transactionally, suppresses duplicate trigger events, and keeps
device-scoped events from crossing phones. The phone reconciles ownership only
from a freshly verified mirror, releases ineligible grants, and stops scheduled
work when a rule is disabled, archived, changed, or revoked.

Automations use the shared bounded WorkManager and opportunistic Cloudflare sync. No
listener creates its own connection and no rule adds LAN, clearnet, FCM, or a
hidden always-on transport. Local execution records remain queued while Core is
unreachable and reconcile without repeating the local side effect.

## How Clara writes a rule

Use the existing `automation_add`, `automation_change`, `automation_archive`,
`automation_query`, and `automation_history` tools. Their exact arguments,
defaults, trigger/action variants, expected revisions, and result fields are
in [Core automations](automations.md#writing-and-maintaining-rules-with-tools).
There is no separate Android playbook or model tool that grants offline
execution. Create a device-scoped rule with the actual paired `device_id`;
Core/Android derive and mirror eligible grants under the rules above.
Inspect run outcomes before claiming execution. A pending rule save is not a
completed action or evidence the phone has received a fresh grant.

## Verification

Core tests cover every trigger and action schema, authority transitions,
revision conflicts, scheduling and recurrence, cooldown, template safety,
device isolation, event outbox retry, approvals, command delivery, local grant
creation and revocation, adversarial local-run reports, duplicate suppression,
and retention. Web tests cover complete rule editing and decision review.

Android unit tests cover parsing, validation, editor models, encrypted mirrors,
offline mutation projection, event normalization, filter parity, ownership
reconciliation, grant digests, deterministic run IDs, local scheduling,
cooldown, lineage, and failure recovery. Instrumented tests cover the native
editor, lifecycle restoration, durable event queues, local WorkManager
execution, notification delivery, process reopening, and the real Android
sources used by eligible triggers. Production Cloudflare acceptance verifies rule
sync, authenticated event upload, durable commands and results, and cleanup of
the temporary paired device.

The focused production gate is:

```bash
ANDROID_SERIAL=emulator-5554 CLARA_LIVE_AUTOMATIONS_ONLY=true \
  ./apps/clara-app/scripts/test-live-clara.sh
```

It pairs a fresh device through the v4 Cloudflare payload, creates a device rule,
waits for Android to mirror each canonical Core revision, updates, archives,
restores, uploads a signed namespaced connectivity event, observes its terminal
Core run on Android, archives the rule again, independently verifies the exact
Core file-backed state, and then removes the test rule, run, event, and pairing.
The same lifecycle also runs inside the complete live Clara gate without the
focused environment flag. Release acceptance additionally installs the signed,
minified APK and proves its Cloudflare pairing, navigation, and reviewed phone-command
round trip with:

```bash
ANDROID_SERIAL=emulator-5554 ./apps/clara-app/scripts/test-release-clara.sh
```

Core rules, runs, outbox delivery and historical grants use per-user server files.
Phone commands, audit and sync receipts retain their existing SQLite owner; Android
local persistence is unchanged. See [automation storage and migration](automation-storage.md)
for recoverable command links, result saves, revocation and Pipe acknowledgement boundaries.
