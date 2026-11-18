# Clara for Android

This is the existing thin web wrapper, connected to Clara's current account API.
Pairing accepts public HTTPS origins only.

Sign in to Clara in a browser, open **Connect**, create a pairing code, and scan
it with the Android app. The code links the phone to that signed-in account.
The signing key stays in Android Keystore; returning devices renew web access
without storing a password. Logging out or unpairing revokes that device.

Screens, chat, settings and media come from the website. Native code handles
pairing, WebView, the file picker, downloads and fullscreen media. This build
does not include push notifications.

Build with JDK 21 and Android SDK 36:

```sh
./gradlew :app:testDebugUnitTest :app:lintRelease :app:assembleRelease
```

Release signing uses `~/.config/clara/android-release.properties`. Signing files
and credentials stay outside Git. The application ID remains `clara.app`, so a
release signed with the existing key can update the installed app in place.

To publish the signed build to authenticated users, install
`app/build/outputs/apk/release/app-release.apk` as
`<dataRoot>/shared/android/Clara.apk` on the server. Connect provides its download
link; APKs and signing material are not committed.
