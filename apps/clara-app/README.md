# Clara for Android

Clara’s Android app is a small wrapper for the server-hosted web UI. Open Connect in an authenticated desktop browser, generate a pairing QR code, and scan it with the Android app. The QR contains a public HTTPS origin and an expiring, single-use pairing authorization. The app keeps its signing key in Android Keystore and renews device-bound web sessions automatically.

The existing Cloudflare tunnel forwards to Core’s authenticated web proxy. No new tunnel is provisioned. See [the replacement contract](../../docs/android-replacement.md) for authentication and activation boundaries.

The app has one Gradle module, `:app`. All chats, settings, files, calendars, and other application screens come from Core. It does not collect phone data or run background providers. Selected uploads use Android’s file picker; downloads ask for an explicit destination.

Optional Firebase push notifications are enabled in Connect. The app asks for notification permission, registers through its paired identity, and uses WorkManager to retry registration after connection loss or restart. Firebase alerts contain generic text and open the saved Notifications conversation. Network-state, wake-lock and boot permissions support FCM and registration recovery; there is no foreground service or persistent Clara connection. Google Play services are required for push. See [notifications](../../docs/notifications.md).

Build with JDK 21 and Android SDK 36:

```sh
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

Release packaging uses the existing external signing properties file, `~/.config/clara/android-release.properties`. Signing secrets and keystores stay outside this repository.

```sh
./gradlew :app:assembleRelease
```

Core's native pairing/proxy integration is recorded in the [phone/mobile handoff](../../docs/go-phone-mobile-handoff.md). That server release does not prove a particular APK is installed or accepted on a personal phone. Personal-device installation and tunnel changes remain separate operator actions.

## Local acceptance

Use Node 24, JDK 21, SDK 36, and a disposable API 35+ emulator with a working
WebView and DocumentsUI. From the repository root build Core's web assets with
`npm run build`. In `apps/clara-app`, build and check the APKs:

```sh
./gradlew :app:testDebugUnitTest :app:lintDebug :app:lintRelease :app:assembleDebug :app:assembleDebugAndroidTest :app:assembleRelease
```

Create a dedicated fixture directory containing a blank 640×480 `camera-qr.png`.
Start the disposable emulator with its back camera set to
`-camera-back imagefile:/absolute/fixture/directory/camera-qr.png`, a dedicated ADB
server port, and an explicit emulator port. The local fixture replaces that image
with each fresh QR code; the scanner must decode it optically. The image places
the QR toward the left to accommodate the emulator camera's rotated crop.
Then, from the repository root:

```sh
ANDROID_HOME=/path/to/Android/Sdk python apps/clara-app/scripts/test-wrapper.py \
  --serial emulator-5582 --adb-server-port 5039 \
  --fixture-directory /absolute/fixture/directory
```

The runner rejects physical-device serials and checks the emulator property before
installing. It uses isolated Core/TLS/proxy servers, private temporary user data,
and mocked inference; results go in the fixture directory. Coverage includes
optical pairing, profile isolation, process persistence, expiry renewal, recovery,
selected uploads, HTTP/blob exports, logout, revocation, unpairing, browser history
and activity recreation. Local browser tests also exercise the actual website,
chat streaming and authenticated WebSocket revocation. No production server or
tunnel is used. The runner temporarily selects its fixture through the existing
`.test-config.json` and restores the original bytes afterwards; run it separately
from other browser checks in that checkout. Debug fixture trust is absent from
the release APK.

If the emulator crashes before ADB starts, use an isolated compatible Linux
userspace with `/dev/kvm`, host networking, a read-only SDK, and only the disposable
AVD and fixture directory writable. Keep the explicit ADB server port and serial;
no host SDK or personal-device changes are needed.
