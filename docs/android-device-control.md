# Android device control

Clara can complete an explicitly requested workflow in another Android
application through a separately enabled accessibility service. Device control
is an extension of Clara Core: Core prepares a bounded command, the paired phone
reviews and executes it, and every command and result travels through the
durable Clara Pipe through Cloudflare.

## Enabling access

Device control is off until the user opens **Phone access**, accepts the primer,
enables Clara in Android's accessibility settings, and chooses individual
applications Clara may operate. Directly installed APKs may require **Allow
restricted settings** in Clara's Android App info before Android permits the
service to be enabled.

The app list starts empty. Financial, authentication, password, system, and
administrative applications remain excluded until the user accepts an
additional application-specific confirmation. Turning device control off stops
the active workflow immediately and clears the Clara allowlist. Android may
continue to show the service as enabled until the user also disables it in
Android settings; the Phone access screen reports those two states separately.

## Review and confirmation

Every command identifies its exact allowed packages and an ordered sequence of
launch, control, text, scroll, gesture, navigation, or wait steps. Android
validates bounded input, package ownership of view identifiers, expiry, and the
complete workflow fingerprint before showing it.

The review screen names the user request, applications, and every action before
execution. Ordinary workflows require an explicit **Run** action. Sensitive
workflows require a fresh Android strong-biometric confirmation and do not fall
back to a PIN or device credential. Declining a request reports the denial to
Core and cannot later be replayed.

Review is bound to the exact command contents and the current local app-policy
revision. Reusing a command identifier with changed contents is permanently
rejected. Changing the app allowlist invalidates an earlier review and requires
the unchanged workflow to be reviewed again.

## Execution boundaries

The accessibility service operates only the packages named in the reviewed
command. It matches explicit view identifiers, visible text, content
descriptions, and optional classes; ambiguous or missing controls fail the
workflow. It never guesses through an unexpected screen.

Password nodes are rejected. The service does not bypass Android permissions,
application authentication, secure windows, work policy, or other operating
system boundaries. Authority, expiry, stop state, active package, and reviewed
fingerprint are checked before and after every step. Only one workflow can run
at a time.

While a workflow is active, Clara shows both an accessibility overlay and an
ongoing Android notification with an immediate **Stop** action. Stopping,
revoking an allowed application, encountering the wrong screen, losing the
service, or failing an action terminates the workflow and reports the actual
result instead of continuing.

## Audit and deletion

The phone retains an encrypted, append-only audit of review, confirmation,
observed state, step starts and results, blocking decisions, failures, stops,
and completion. Events are ordered per command, replay-safe, and delivered to
the command's paired Core identity through the durable outbox. Audit details
record selectors by field rather than copying control values or passwords.

**Delete device-control history** removes local review, execution, and audit
state transactionally, preserves unrelated queued Clara work, and queues a
device-scoped Core purge. Deletion does not modify Android settings or any
operated application.

## Verification

The unit and instrumented suites cover parser limits, authority and biometric
freshness, encrypted persistence, migration, immutable review, decline,
lifecycle recreation, every review state, settings and deletion controls, and
the service executor.

The host-driven acceptance uses a separately installed fixture application and
the real Android accessibility service. It proves exact external control,
visible active state, safe screen mismatch, immediate stop, live allowlist
revocation, durable completion, and audit behavior:

The live acceptance additionally pairs a clean Android installation with Core,
accepts only a v4 Cloudflare pairing payload, receives an ordinary reviewed workflow
through the production Pipe, validates its review notification and immutable
contents in the app process, operates the external fixture, and verifies the
complete result and selector-redacted audit after they return to Core through
Cloudflare.

```sh
cd apps/clara-app
./gradlew :system:testDebugUnitTest :ui:testDebugUnitTest \
  :system:lintDebug :ui:lintDebug \
  :system:connectedDebugAndroidTest :ui:connectedDebugAndroidTest
./scripts/test-accessibility-service.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-accessibility.sh
```

Strong-biometric acceptance must additionally be exercised on the physical
release phone because the disposable emulator has no enrolled biometric.
