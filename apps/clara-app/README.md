# Clara for Android

A native Kotlin/Compose companion for Clara Core. The phone provides consented
Android context/actions, chat, and local recovery state; Core owns acknowledged
data and reasoning. It connects through the authenticated v4 Cloudflare WebSocket
Pipe. It has no alternate LAN or FCM transport.

Read the [product contract](PRODUCT.md), [Android goals](../../docs/android-goals.md),
and [implementation/evidence traceability](../../docs/android-goals-traceability.md).
The full [documentation index](../../docs/README.md#android-companion) links every
capability guide. [Pipe](../../docs/pipe.md) describes the actual transport trust boundary.

## Build

Use JDK 21 and Android SDK/platform 36. The main app's compile/minimum/target SDK
are 36: this build requires Android 16. Point `JAVA_HOME` and `ANDROID_HOME` at
your installed JDK/SDK, or use the ordinary local Android tooling configuration.

```sh
cd apps/clara-app
./gradlew :ui:assembleDebug
./gradlew test lint
```

Modules are `:core` (pure Kotlin/protocol), `:system` (Android integration), and
`:ui` (Compose app), plus `:release-smoke` and `:health-fixture` acceptance helpers.
Version name/code come from [ui/build.gradle.kts](ui/build.gradle.kts); use those
values or the packaged artifact metadata instead of a copied version in a guide.

## Pairing and use

Start Core and its configured Cloudflare proxy/tunnel. Sign in on the web Connect
surface and scan its current QR in Android. Pairing requires the exact v4 parser
shape and single-use token. Opening the app starts foreground sync; leaving it
uses bounded WorkManager catch-up unless explicit live mode is enabled.

Phone access capabilities default off and remain independently consented.
Notifications, contacts, calendar, context, Health Connect, and accessibility
have different grants and review policies. A command accepted by Core is not an
executed phone action. See [phone data architecture](../../docs/android-phone-data-architecture.md).

Host chat listening uses Clara's host microphone through a focus lease. Android's
assistant voice conversation uses on-device Android recognition/TTS. Recorded
voice notes/meetings are uploaded for Core transcription. These microphone paths
are separate; see [voice](../../docs/voice.md) and [voice notes](../../docs/android-voice-notes.md).

## Device verification

Use an explicitly selected API 36 emulator for instrumentation:

```sh
ANDROID_SERIAL=emulator-5554 ./gradlew connectedDebugAndroidTest
```

Live gates such as `scripts/test-live-clara.sh`, `test-live-contacts.sh`,
`test-live-notifications.sh`, `test-live-phone-context.sh`, `test-live-health-connect.sh`,
and `test-live-accessibility.sh` exercise real Core through Cloudflare. They create
fixture data and temporary pairings and can replace/reset the disposable emulator
installation. Read the scripts and use an explicit serial; do not treat them as
read-only probes on a personal phone. `test-upgrade-install.sh` verifies preservation
across replacement installs.

## Signed release

Release signing comes from `CLARA_ANDROID_SIGNING_PROPERTIES` or
`~/.config/clara/android-release.properties`, with `storeFile`, `storePassword`
(or `storePasswordFile`), `keyAlias`, and `keyPassword` (or `keyPasswordFile`).
Keep signing material outside the checkout. Production certificate identity is
pinned by the packaging/acceptance scripts.

```sh
./scripts/package-release.sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-release-clara.sh
```

Packaging builds a minified/non-debuggable signed APK, validates signing and
16 KiB ZIP/native alignment, and writes `dist/` artifacts. It needs SDK build
and command-line tools, `jq`, `unzip`, and `readelf`. See [PRODUCT.md](PRODUCT.md)
for the full release gate.

For an authorized physical-phone acceptance/install, use
`scripts/test-phone-clara.sh` with exact `ANDROID_SERIAL` and
`CLARA_EXPECTED_PHONE_MODEL`. It replaces in place and preserves app data; it is
a real install/pairing/action/background-delivery test. Emulator results cannot
close hardware/OEM/biometric acceptance. See [traceability](../../docs/android-goals-traceability.md).
