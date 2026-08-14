# Clara Android

The Android app is a Capacitor shell for Clara's existing web UI. By default it loads the Clara server through the Android emulator's host alias:

```sh
http://10.0.2.2:3000
```

That keeps Clara's existing HTTP-only login cookies same-origin with the UI while making local emulator runs work without DNS setup. A bundled web build is still synced into the native project, but the default Android runtime is the configured Clara server.

## Build

Use the repo's Node version before building:

```sh
source ~/.nvm/nvm.sh
nvm use 24
```

Build a debug APK:

```sh
npm run android:build
```

The debug APK is written under:

```sh
android/app/build/outputs/apk/debug/
```

To target a different Clara host or IP:

```sh
CLARA_ANDROID_SERVER_URL=http://clara.local:3000 npm run android:build
```

Open the native project in Android Studio:

```sh
npm run android:open
```

Run the connected Android e2e tests on an attached device or running emulator:

```sh
npm run android:e2e
```

On this workstation, launch the e2e emulator with:

```sh
npm run android:emulator
```

That uses the `clara_api35` AVD by default and disables the emulator Vulkan renderer. The default Vulkan/SwiftShader path crashes before ADB attaches on this machine; the checked-in launch script uses `-gpu swangle -feature -Vulkan`, which was verified with `connectedDebugAndroidTest`. To use a different AVD:

```sh
CLARA_ANDROID_AVD=clara_medium_api36 npm run android:emulator
```

The checked-in network security config permits cleartext only for the local development hosts used by the Capacitor shell: `10.0.2.2`, `127.0.0.1`, `localhost`, and `clara.local`. Use HTTPS for other hosts, or add the explicit development host to `android/app/src/main/res/xml/network_security_config.xml`.

## Local Toolchain

This checkout expects:

- Node 24 via `~/.nvm`
- OpenJDK 21 for Gradle/Android builds
- Android SDK command-line tools
- Android SDK Platform 36
- Android SDK Build-Tools 36.0.0

The SDK is installed at `~/Android/Sdk` on this workstation. The Android build scripts default `ANDROID_HOME` to `~/Android/Sdk` and `JAVA_HOME` to `~/.local/jdks/temurin-21` when those variables are not already set.
