# Android web access and authentication

Clara's Android app is a QR-paired wrapper for the Go-served web interface.
Native authentication and tunnel forwarding are composed by
[Core mobile access](../packages/core/mobile.go); application screens and policy
stay with the same Core APIs used by desktop browsers. See the
[Android product contract](../apps/clara-app/PRODUCT.md) and
[build/acceptance guide](../apps/clara-app/README.md).

## Pairing and sessions

Open Connect in an authenticated desktop browser and generate a QR for the desired
profile. The QR carries the public HTTPS origin and an expiring, single-use pairing
authorization. The wrapper proves possession of its device key; returning devices
sign fresh challenges. A short-lived, single-use handoff creates the device-bound
HttpOnly browser session. Signing keys remain in Android Keystore, never page
JavaScript or navigation URLs.

The paired profile is fixed. To change it, unpair and scan a QR for the new profile.
A one-hour cookie renews through the native key. Explicit logout revokes the device;
Connect can revoke it remotely. Revocation invalidates HTTP requests and closes
active proxy streams/WebSockets. Desktop PIN sessions remain independent.

## Existing tunnel and browser capabilities

Core reads `edge/cloudflare-proxy.json` under its data directory. The existing
Cloudflare tunnel targets the configured loopback proxy port (default `44444`),
which forwards the website, APIs, streams and WebSockets. The proxy admits paired
wrapper requests or the narrow authentication bootstrap. It does not distribute
a shared tunnel credential or provision another tunnel.

The wrapper keeps native lifecycle, file chooser/download and optional Firebase
notification handoffs. Application chat, files, events, todos and automations use
the server-hosted interface. Core notifications are ordinary messages in the
Notifications conversation; optional FCM alerts open that saved conversation.

There are no native phone data mirrors, contact/calendar/health providers, offline
phone command queues or binary Pipe protocol. Old companion clients and their
QR protocol are unsupported. Retired personal records are not erased by code
updates. The dedicated Linux [phone display](phone-display.md) remains independent.

## Verification boundaries

The [native mobile handoff](go-phone-mobile-handoff.md) records the integrated
server boundary and its dated release proof. Local browser and disposable-emulator
checks establish the assertions they actually exercise; they do not establish
personal-phone installation or current physical-device acceptance.
Use the Android guide for the isolated emulator procedure. Do not change a live
tunnel, install on a personal phone or run live inference during repository checks.
