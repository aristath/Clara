# Clara for Android — product contract

This is the final native companion for one owner of one Clara box. It is not a
web wrapper and it is not a reduced mobile edition. The box remains the source
of truth; the phone keeps a safe offline mirror and an idempotent outbox for
work that must survive a lost connection.

## Experience

The app should feel like a quiet field notebook connected to a trusted
companion, not an admin dashboard. The first useful action is always within one
thumb movement. Connection problems are described in plain language and never
erase local data or drafts.

Primary navigation is `Chat · Calendar · Todos · More`. More contains every
other Clara surface: Overview, Profile, Files, Artifacts, Memory, Skills,
Settings, Connect, and Diagnostics. No web menu capability is omitted.

The persistent signature is the **Clara thread**: a slim vertical stroke at the
leading edge of the active surface. Its texture and adjacent text communicate
`On this network`, `Private route`, `Syncing`, or `Offline`; colour is never the
only signal.

### Tokens

Core palette (derived containers may vary for light and dark themes):

- Ink `#101312` — dark background and primary text
- Paper `#F4F2E9` — light background and dark-theme text
- Moss `#2E7D67` — primary action and trusted connection
- Mint `#9FE3C7` — selection and assistant accents
- Amber `#D99A32` — attention, due soon, degraded state
- Coral `#CB5C52` — destructive action and failure

Typography uses the platform sans face for messages, lists, and forms. A mono
face is reserved for Clara labels, timestamps, paths, identifiers, code, and
small headings. Body text is never smaller than 15sp and controls have at least
a 48dp target.

Surfaces use 8dp corners, one-pixel keylines, and restrained elevation. Motion
is limited to navigation continuity, the active thread, and state changes; all
motion respects the system animation setting.

## Layout contract

Pairing:

```text
┌──────────────────────────────┐
│  Clara                       │
│  ┃ Your box, in your pocket  │
│  ┃                           │
│  ┃ [ Scan Clara code       ] │
│  ┃                           │
│    Pairing links open here   │
│    Manual recovery           │
└──────────────────────────────┘
```

Primary screen:

```text
┌──────────────────────────────┐
│ Screen title    Private route│
├──────────────────────────────┤
│┃                             │
│┃  screen content             │
│┃                             │
├──────────────────────────────┤
│ Chat  Calendar  Todos  More  │
└──────────────────────────────┘
```

Editors and detail views replace the content area, retain an explicit back
action, keep destructive actions separated, and preserve unsaved input across
configuration changes and process recreation.

## Complete feature surface

| Surface     | Required native workflows                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pairing     | Scan QR, open pairing link, validate expiry/key/onion, manual recovery, retry, unpair                                                                                        |
| Chat        | Create/select/rename/archive/clear/delete sessions, edit/resend/revert, structured messages, images, tools, forced skills, reactions, stream/reconnect, steer, stop, compact |
| Calendar    | Month/agenda navigation, create/edit/delete events, all-day/time-zone/recurrence/duration/location/notes                                                                     |
| Todos       | Open/completed views, create/edit/complete/delete, priority, due date, tags, ordering, dependency graph                                                                      |
| Overview    | Clara status, current run/activity, next events, due work, box health summary                                                                                                |
| Profile     | View/edit owner label and PIN, view/edit Clara identity, browse and restore identity history                                                                                 |
| Files       | Browse, search, read/edit text, create folder/file, rename/move/delete, upload/download/share binary files                                                                   |
| Artifacts   | Browse metadata/previews, open/download/share, upload supported assets                                                                                                       |
| Memory      | Stats, search/filter/page, create/edit/delete/reinforce records, tags and metadata                                                                                           |
| Skills      | List/create/edit/delete/reset built-in skills with instructions and tool policy                                                                                              |
| Settings    | Every user preference and safe device setting exposed by Core, validated before save                                                                                         |
| Connect     | Current route/sync state, paired devices, revoke device, copy diagnostics, re-pair                                                                                           |
| Diagnostics | Box/app versions, LLM/MCP/memory/disk/transport health, refresh and share a redacted report                                                                                  |

## Reliability contract

- The phone identity and pinned box identity survive upgrades and ordinary
  reinstall/restore behavior permitted by Android; secrets never enter logs,
  backups, screenshots, or unencrypted preferences.
- A pairing code is short-lived and single-use. The pairing deep link and QR
  carry the same payload and follow the same validation path.
- LAN is preferred when verified reachable; Tor is the durable global route.
  Switching routes never changes identity or loses queued work.
- Mirror updates are transactional and checksum-verified. Mutations use stable
  idempotency keys until acknowledged. Conflict and retry states are visible.
- Background work follows Android lifecycle limits: foreground live sync only
  while the user is actively using it or explicitly requests it; push/wake and
  scheduled work perform bounded catch-up.
- Leaving the app stops the non-sticky live service and queues network-constrained
  catch-up. Unique WorkManager jobs retry with backoff, run at most four minutes,
  and use the same pinned LAN-to-Tor route ladder without starting a background
  foreground service.
- A user may explicitly keep the realtime Pipe connected after leaving Clara.
  Android notification consent is required, the service becomes sticky only for
  that opt-in, and its persistent notification never exposes route details.
- Every database schema has forward migrations and recovery tests. App upgrades
  must preserve pairing, mirror data, drafts, downloads, and queued work.

## Verification contract

Every screen has pure state/reducer tests and Compose interaction tests. The
transport, pairing parser, certificate pinning, database migrations, sync,
outbox, reconnect, route fallback, file transfer, and redaction have unit and
integration tests. Instrumented tests cover process death, rotation, dark/light
theme, large text, TalkBack semantics, offline recovery, deep links, QR camera
denial, and upgrade installs. Release acceptance additionally requires Core's
full suite, protocol vectors in TypeScript and Kotlin, emulator end-to-end tests
against `clara.local`, and a signed APK smoke-tested on the target phone.

Run the literal replacement-install check on an explicit disposable emulator:

```sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-upgrade-install.sh
```

It installs a lower-version APK; seeds pairing, mirrored data, drafts, queued
RPC work, a verified download, and a staged upload; replaces it with the current
APK; and verifies that the new process can still use every preserved item.

Run the live Android-to-box acceptance suite against Clara itself with:

```sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-clara.sh
```

The script mints a normal one-time QR payload through Clara's trusted local
service authentication, drives the native app, verifies every menu surface,
exercises reversible chat, todo, and calendar writes, and revokes only the test
device registration it created.

Run the same acceptance flow through Clara's onion service, with the LAN hint
deliberately made unreachable, using:

```sh
ANDROID_SERIAL=emulator-5554 CLARA_TEST_ROUTE=tor ./scripts/test-live-clara.sh
```

Finally, exercise the exact optimized, signed APK as a black-box application on
an explicit disposable emulator. This gate verifies that the non-debuggable
release pairs, navigates its primary and secondary UI, and exposes every native
destination after R8 optimization:

```sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-release-clara.sh
```

Set `CLARA_TEST_ROUTE=tor` on the same command to force the signed artifact
through Clara's onion service.

On the physical phone, use the non-destructive signed-release gate. It replaces
Clara in place, keeps app data and the resulting pairing, and removes only its
temporary UI-automation helper. Set `CLARA_EXPECTED_PHONE_MODEL` to guard
against selecting the wrong attached device. A forced-Tor run automatically
re-pairs over the normal route ladder afterward so it does not leave the phone
with the deliberately unreachable LAN test address:

```sh
ANDROID_SERIAL=<phone-serial> \
CLARA_EXPECTED_PHONE_MODEL='<adb model>' \
./scripts/test-phone-clara.sh
```

### Release signing

Release builds are always optimized and must be signed. Keep the signing material
outside the repository at `~/.config/clara/android-release.properties` (or point
`CLARA_ANDROID_SIGNING_PROPERTIES` at an equivalent file):

```properties
storeFile=/absolute/path/to/clara-android-release.p12
storePasswordFile=/absolute/path/to/clara-android-release.password
keyAlias=clara
keyPasswordFile=/absolute/path/to/clara-android-release.password
```

Direct `storePassword` and `keyPassword` values are also supported, but
password files avoid duplicating secrets in configuration.

The release gate is `./scripts/package-release.sh`. It builds the optimized APK,
refuses unsigned or unexpectedly signed output, and writes the installable APK
plus its SHA-256 checksum to `dist/`.
