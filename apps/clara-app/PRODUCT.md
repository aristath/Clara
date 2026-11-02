# Android product contract

The APK displays Clara’s actual web UI through the existing tunnel. It owns QR scanning, a non-exportable signing key, authenticated browser handoff, connection recovery, and the Android file and lifecycle interactions needed by that website.

A QR authorizes exactly one pairing with the profile that generated it. Returning devices sign a fresh challenge. A short-lived, single-use handoff establishes an HttpOnly device cookie; ordinary expiry renews through the native key. Logout revokes the device and erases local pairing after server confirmation. Server revocation invalidates HTTP, streaming, and WebSocket access.

Optional Firebase Cloud Messaging alerts open Core's saved Notifications conversation. Registration uses the paired identity and WorkManager retries; delivery uses Android's shared FCM connection. Notification permission and explicit opt-in are required. Alerts contain generic text, and logout, revocation or re-pairing invalidate the subscription. No foreground service or persistent connection to Clara is needed.

No native replicas of application screens, phone providers, persistent folder access, accessibility, capture, assistant roles, notification listeners, contacts, calendars, location, health, or device commands are part of this product.

Validation uses local fixture servers and an explicitly selected disposable emulator. Release TLS validation remains enabled. Debug fixture trust must never enter a release APK. Production and personal-device acceptance require separate authorization.
