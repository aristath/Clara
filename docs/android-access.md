# Android app — access & integration reference

Research doc (2026-08-26) on how deeply Clara's Android app can integrate with
the phone, and what that means for the architecture. Reference for later
sessions; update here as phone-side capabilities are built.

## Context

- App: `apps/clara-app/` — native Kotlin/Compose, 3 modules (`:core` pure
  JVM, `:system` Android, `:ui` Compose).
- **Sideloaded APK** (no Play Store). Sideloaded apps get exactly the same
  permission system as store apps — no policy gates, but also no special
  privileges.
- Target: Nothing Phone 4a Pro, minSdk 36 (Android 16), Nothing OS
  (near-stock AOSP, no aggressive OEM battery kills).
- Pipe = E2E transport (device-key handshake, changelog sync, tombstones).
  Box is the brain; the phone today is a chat client + offline mirror.

## Tier 0 — already have (no new permissions)

Network/TLS (INTERNET) for the pipe, camera (QR scanner), private app storage
(SQLite mirror), `dataSync` foreground service, FCM doorbell.

## Tier 1 — runtime permissions (one user prompt, revocable anytime)

| Access               | Permission                                                          | What Clara gets                                                                          |
| -------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Calendar             | `READ_CALENDAR` / `WRITE_CALENDAR`                                  | Full local calendar — events, attendees, busy status; `ContentObserver` for live changes |
| Contacts             | `READ_CONTACTS` / `WRITE_CONTACTS`                                  | Names, numbers, emails — resolve "Mom" in an SMS                                         |
| SMS                  | `READ_SMS` / `RECEIVE_SMS` / `SEND_SMS`                             | Read incoming SMS (bank codes, delivery notifications, OTPs), real-time receive          |
| Call log             | `READ_CALL_LOG` / `WRITE_CALL_LOG`                                  | Missed calls, numbers                                                                    |
| Location             | `ACCESS_FINE_LOCATION`                                              | Coarse now; fine **background** location additionally needs "Allow all the time"         |
| Media                | `READ_MEDIA_IMAGES` / `READ_MEDIA_VIDEO` / `READ_MEDIA_AUDIO` (13+) | Photos/audio from the gallery                                                            |
| Mic                  | `RECORD_AUDIO`                                                      | Voice notes                                                                              |
| Notifications (post) | `POST_NOTIFICATIONS` (13+, runtime)                                 | Local reminders/alarms                                                                   |
| Exact alarms         | `USE_EXACT_ALARM` (14+)                                             | Precise local reminder timing                                                            |

This is the whole "deep integration" layer available to a normal app.

## Tier 2 — settings-opt-in privileged services (user flips a toggle, no prompt)

- **Notification Listener** (`BIND_NOTIFICATION_LISTENER_SERVICE`) — reads
  **all** app notifications on the phone. The big one: catches WhatsApp/Signal/
  email pushes that SMS can't see. Notification Listener + SMS ≈ near-complete
  awareness of what's pinging the user.
- **Usage Access** (`PACKAGE_USAGE_STATS`, "Usage access" toggle) — foreground
  app, screen time.
- **Media projection** — screen mirroring, per-session user consent.
- **Device admin** — mainly wipe-on-revoke; skip.
- **Accessibility service** — sees everything on screen + can send input.
  Most powerful, most invasive. Sideload removes Play's scrutiny, but avoid it
  — trust bomb, and Notification Listener covers ~90% of the use cases.
- **VpnService** — user-approved; could observe/route all device traffic.
  Legit, overkill, scares users.

## Tier 3 — hard limits (without root / system signing)

- No reading other apps' private data.
- No bypassing `FLAG_SECURE` (banking apps).
- No global input injection.
- No intercepting other apps' network traffic (except via the VPN route).

The app sandbox is real; nothing in Tier 3 is available to a normal APK.

## Clara architecture implications

Natural shape: **phone = sensor, box = brain**.

- The app watches the granted categories, normalizes them into pipe entities
  (`phone_calendar`, `phone_sms`, `phone_contacts`, `phone_notifications`,
  …) using the existing changelog/tombstone model.
- The box brain acts on them: schedule briefings from the calendar, "your
  flight confirmation came through" from SMS, reminders fired via the FCM
  doorbell.
- **Consent model** (mirrors the settings redaction allowlist philosophy):
  per-category opt-in in app settings; new categories default to NOT synced;
  fail-safe. Everything still crosses E2E over the existing device-key
  handshake, so transit security is unchanged; data at rest lands on the
  user's own box.

## Platform notes (target: Nothing Phone 4a Pro, Android 16 / API 36)

- Nothing OS is stock → long-lived foreground services and the notification
  listener survive (no OEM battery murder).
- Android 16: edge-to-edge enforced (UI work); background fine-location has
  an extra rationale gate; `USE_EXACT_ALARM` for precise local reminders.
- **Build risk to verify early**: Android 16's 16 KB memory pages — if the
  device runs a 16 KB kernel config, native libraries (tor-android is native)
  must be 16 KB-aligned. Invisible until it crashes on-device.

## Suggested build order (proposed, not yet decided)

1. Calendar — biggest usefulness jump alone (schedule-aware briefings/reminders)
2. Notification Listener — app push awareness
3. SMS — most sensitive; gate behind explicit per-category toggle
4. Contacts — name resolution support for the above

Status: research only. No `phone_*` entities, no consent UI, no sensor
services built yet.
