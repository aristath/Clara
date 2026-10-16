# Android goals traceability

> This is the 2026-08-29 acceptance ledger, not verification of the current
> checkout or release. Test counts, deployment commits, APK digest, and statuses
> below describe that checkpoint. The 2026-10-08 documentation refresh checked
> source and selected Core services; it did not rerun Android emulator, live
> mutation, release, or physical-phone gates.

Current implementation changes include Qwen3-ASR recording transcription,
server-owned incremental contact synchronization and native provider writes,
and the current Cloudflare trust boundary. See [voice notes](android-voice-notes.md),
[contacts](android-contacts.md), [Pipe](pipe.md), and the
[Android build guide](../apps/clara-app/README.md). The product goals remain
requirements; the manifest's v3 deep-link filter and v4 parser mismatch is an
implementation gap documented in the Pipe guide.

This document maps the completion contract in `android-goals.md` to the
production implementation and its acceptance evidence. It is deliberately not
a roadmap or a substitute for the product contract. A green test is evidence
for a requirement only when the test exercises the relevant invariant.

## Completion state recorded on 2026-08-29

All product areas are implemented and accepted on the representative Android
16 emulator against the deployed Clara Core through the production Cloudflare endpoint
Pipe. The remaining release-acceptance item is the current signed build on the
target physical Nothing phone, including its OEM battery management. The phone
was not attached during the 2026-08-29 audit, so that evidence is explicitly
pending rather than inferred from emulator results.

| Contract area                                   | Primary implementation and behavior evidence                                                                                                                                        | Acceptance evidence                                                                               | State                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Product principles and offline-first invariant  | `apps/clara-app/PRODUCT.md`; `system/.../sync/MirrorDb.kt`, `OfflineMutations.kt`, `OfflineRpcProjection.kt`, `SyncEngine.kt`; durable draft, upload, recording, and command stores | `MirrorDbInstrumentedTest`, `OfflineMutationsTest`, restoration tests, replacement-install gate   | Implemented and accepted                  |
| Pairing and identity                            | `core/.../Pairing.kt`; `system/.../pipe/QrPayload.kt`, `ManualPairing.kt`, `PinnedBoxTrust.kt`, `BoxEndpoint.kt`; `ui/.../ConnectScreen.kt`                                         | parser/crypto tests, pairing and lifecycle instrumented tests, live and signed release gates      | Implemented and accepted                  |
| Navigation and visual language                  | `ui/.../components/ClaraShell.kt`, `navigation/AppNavigation.kt`, Catppuccin theme and notification appearance, adaptive icon resources                                             | shell/navigation/palette/icon/security instrumented tests and signed black-box navigation         | Implemented and accepted                  |
| Chat                                            | `system/.../chat`, `ui/.../screens/ChatSurface.kt`, shared Markdown and tool presentation, durable composer/attachment/action state                                                 | chat model/order tests, Markdown and primary-screen Compose tests, Core E2E, live Cloudflare gate | Implemented and accepted                  |
| Todos                                           | `ui/.../screens/TodosScreen.kt`, ordered tag editor and palette contrast, dependency-aware ordering, reminders and collection widget                                                | todo model/UI/widget/reminder tests, offline projection and live Cloudflare mutations             | Implemented and accepted                  |
| Clara calendar                                  | `ui/.../screens/CalendarScreen.kt`, recurrence expansion, reminders, conflict presentation, dated todo projection                                                                   | calendar JVM/Compose/provider tests, live provider and Core round trip                            | Implemented and accepted                  |
| Android assistant presence                      | real voice-interaction service/session/recognizer, assist-context filter, Android share/process-text entry points, shortcuts, actions widget, Quick Settings tile                   | assistant role/session/speech/context and system-entry instrumented tests                         | Implemented and accepted                  |
| Notification and communication awareness        | listener, policy, lifecycle queue, Core history/intelligence/tools, reviewed Android notification actions                                                                           | policy/lifecycle/action tests and dedicated live notification Cloudflare gate                     | Implemented and accepted                  |
| Messaging and calling without replacement roles | reviewed notification reply, `smsto:` composition, dial preparation, biometric direct-call review                                                                                   | communication and call-review tests; signed Core-to-phone call handoff                            | Implemented and accepted                  |
| Bidirectional Android calendar linkage          | Android provider scanner/writer plus Core linkage, ownership, revision, conflict, tombstone, and purge stores                                                                       | complete provider instrumented suite and production Cloudflare bidirectional acceptance           | Implemented and accepted                  |
| Contacts and relationships                      | selected/all modes, field minimization, staged snapshot, Core search/resolve/link tools, reviewed native create/edit handoff                                                        | provider, scope, Core tool, and dedicated live contacts Cloudflare gates                          | Implemented and accepted                  |
| Location and device context                     | governed location/activity/geofence/device collectors, named places, retention and category purge, Core tools                                                                       | unit/provider/UI tests and dedicated approximate/precise live Cloudflare gate                     | Implemented and accepted                  |
| Camera, voice, media, screen, and files         | picker-first attachments, local OCR/QR, voice notes, meeting audio, explicit MediaProjection, selected folders, resumable verified transfers                                        | capture/recording/folder/upload tests, restoration tests, signed document handoff                 | Implemented and accepted                  |
| Health Connect                                  | per-type read/write authority, preview, history/background scopes, source-preserving import, biometric Clara writes, purge                                                          | JVM/UI/provider tests and dedicated import/write/revocation live Cloudflare gate                  | Implemented and accepted                  |
| Accessibility-powered operation                 | per-app policy, protected defaults, bounded workflow schema, review/biometric authority, visible stop control, step audit                                                           | policy/coordinator/service/review/adversarial tests and live Cloudflare accessibility gate        | Implemented and accepted                  |
| Device actions and automation                   | durable command lifecycle, reviewed public-API actions, governed rule/run lifecycle, local ownership grants and offline execution                                                   | device-command and automation suites, signed handoff, aggregate live automation gate              | Implemented and accepted                  |
| Phone data and Core architecture                | explicit snapshot, observation, and command flows; authenticated device binding; retention/purge; untrusted model boundary                                                          | Core unit/E2E, Android queue/process-death tests, all five dedicated phone-data Cloudflare gates  | Implemented and accepted                  |
| Consent, security, and auditability             | coherent Phone access surface, primers, exact scopes, previews, effective-state recovery, Keystore-backed encrypted storage, deletion, biometric fingerprints, action audit         | capability Compose tests, permission/service/provider tests, adversarial stale/replay/scope tests | Implemented and accepted                  |
| Notifications, background work, and reliability | purposeful channels, crash-safe actions, durable Core delivery, bounded 15-minute WorkManager catch-up, explicit realtime mode, restore receivers                                   | background/lifecycle/reminder/upgrade tests and replacement-install gate                          | Implemented; OEM battery evidence pending |
| Hard boundaries and non-goals                   | no restricted message/call-log roles, no backup, screenshot-safe main UI, secure-screen filtering, Cloudflare-only endpoint/parser/socket path                                      | manifest/security/assist tests, release manifest inspection, Cloudflare route assertions          | Implemented and accepted                  |

The feature-specific authority, failure, recovery, and test contracts are in:

- `android-assistant.md`
- `android-attachments.md`
- `android-automations.md`
- `android-calendar-linkage.md`
- `android-capture.md`
- `android-clock-actions.md`
- `android-communication.md`
- `android-contacts.md`
- `android-destinations.md`
- `android-device-actions.md`
- `android-device-control.md`
- `android-health-connect.md`
- `android-meeting-recording.md`
- `android-notifications.md`
- `android-phone-context.md`
- `android-phone-data-architecture.md`
- `android-phone-folders.md`
- `android-screen-recording.md`
- `android-voice-notes.md`

## Historical verified checkpoint — 2026-08-29

The evidence below was regenerated against app/tooling commit `9453ced1`, with
Clara Core `8247c4aa` deployed on `clara.local`:

- Core pre-commit gate: formatting, lint, TypeScript checks, both production
  builds, 1,097 unit tests, and 48 E2E tests passed.
- Android `check connectedCheck`: 965 JVM tests with two intentional skips and
  515 connected-device tests with eight intentional live/fixture-only skips;
  zero failures or errors. All Android lint and module checks passed.
- Aggregate production gate: every native surface, reversible chat/todo/event
  changes, bidirectional CalendarProvider linkage, and governed automation
  passed through the Cloudflare Pipe.
- Dedicated production gates passed for notification lifecycle/actions,
  contacts and reviewed writes, approximate/precise context, Health Connect
  import/write/revocation/purge, and accessibility operation.
- Replacement install from version code `26082912` to `26082913` preserved
  pairing, mirror data, drafts, queued work, a verified download, and a staged
  upload.
- Signed optimized `2026.8.29.14` passed pairing, navigation, and a real
  Core-to-phone action through Cloudflare. With the live service stopped, WorkManager
  fetched a targeted silent notification, displayed it, and acknowledged it to
  Core in the same bounded catch-up. The regression gate covers receipts
  discovered by a follow-up mirror pull. The served APK bytes match SHA-256
  `2e5bb8fc4e35f43d4c9a0108e5a59a999d62994842f4db9670dbce13444d2fb7`.
- APK packaging now fails unless 16 KB ZIP alignment passes and every arm64
  native-library `PT_LOAD` segment is aligned to at least `0x4000`. All eight
  arm64 libraries pass. Release inspection confirms a non-debuggable API 36
  application signed by the pinned production certificate, with backups and
  cleartext traffic explicitly prohibited by the merged manifest.

## Physical-phone closeout procedure

The remaining acceptance is intentionally hardware-specific and must not be
marked complete from emulator evidence. With the target phone attached and
unlocked, run the non-destructive signed gate with an exact serial and model:

```sh
cd apps/clara-app
ANDROID_SERIAL=<phone-serial> \
CLARA_EXPECTED_PHONE_MODEL='<adb model>' \
./scripts/test-phone-clara.sh
```

That gate replaces Clara in place, preserves its data, validates the exact
signed version, accepts only a v4 Cloudflare payload, navigates every native surface,
executes a real Core-to-phone command, and leaves the app installed and paired.
It records the phone's page size, standby bucket, and background app-op; rejects
an inactive persistent live service; proves WorkManager remains scheduled; then
keeps the app closed while requiring a targeted silent notification and its
Core acknowledgement through Cloudflare. Its five-minute settle period excludes the
opportunistic leave-app job, so the default 45-minute deadline exercises
Android's inexact periodic schedule and Nothing OS battery management. Until
that exact gate passes on the target phone, physical-device and OEM battery
acceptance remain pending. The accelerated emulator run used a zero-second
settle only to validate the end-to-end probe mechanics and is not OEM evidence.
