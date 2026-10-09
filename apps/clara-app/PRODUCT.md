# Clara for Android — product contract

This is the product and acceptance contract. Implementation details, build/release
commands, and dated evidence live in the [Android README](README.md),
[documentation index](../../docs/README.md), and
[traceability ledger](../../docs/android-goals-traceability.md).
Current transport uses public-CA TLS to Cloudflare and phone-key challenge
authentication; saved box-key metadata is not a WebSocket TLS trust anchor.
See [Pipe](../../docs/pipe.md) for that boundary and the v3 manifest/v4 parser
deep-link mismatch. A required behavior here is not, by itself, proof of current acceptance.

This is the final native companion for one owner of one Clara box. It is not a
web wrapper and it is not a reduced mobile edition. The box is the durable,
queryable source of truth. The phone is a connector to Android providers and
keeps only credentials, provider-id mappings, sync cursors, temporary files,
bounded disposable UI caches, and an idempotent outbox for unacknowledged work.

## Experience

The app should feel like a quiet field notebook connected to a trusted
companion, not an admin dashboard. The first useful action is always within one
thumb movement. Connection problems are described in plain language and never
erase local data or drafts.

Primary navigation lives in the quiet drawer opened by the header hamburger.
It contains Chat, Calendar, Todos, Automations, Profile, Settings, Connect, and
Diagnostics. Active conversations are nested beneath Chat; archived
conversations remain inside their own collapsed submenu. Less-frequent Core
surfaces are opened contextually by the workflows that need them rather than
occupying permanent navigation space.

The compact header is Clara's persistent presence: hamburger on the left,
Clara's connectivity dot plus actual emoji/status in the middle, and contextual
actions on the right. Connectivity always has a text alternative such as `Clara
connected`, `Starting private route`, `Connecting to Clara`, or `Offline`;
colour is never the only signal. There is no decorative leading rail or pinned
bottom navigation.

### Tokens

Core palette (derived containers may vary for light and dark themes):

- Ink `#101312` — dark background and primary text
- Paper `#F4F2E9` — light background and dark-theme text
- Moss `#2E7D67` — primary action and trusted connection
- Mint `#9FE3C7` — selection and assistant accents
- Amber `#D99A32` — attention, due soon, degraded state
- Coral `#CB5C52` — destructive action and failure

The selected Catppuccin flavor also owns the accent on every Clara Android
notification and foreground-service notice. Changing flavor silently retints
already posted notices, and all such notices use Clara's monochrome status icon
rather than a generic Android recording or connectivity glyph. The visible
accessibility stop control uses the same flavor's base, text, and accent pair;
every flavor is checked against WCAG AA rather than assuming white text is safe.

Typography uses the platform sans face for messages, lists, and forms. A mono
face is reserved for Clara labels, timestamps, paths, identifiers, code, and
small headings. Body text is never smaller than 15sp and controls have at least
a 48dp target.

Surfaces use 8dp corners, one-pixel keylines, and restrained elevation. Motion
is limited to navigation continuity and state changes; all motion respects the
system animation setting.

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
│ ☰     ● 👋 Clara status     ⋮ │
├──────────────────────────────┤
│                              │
│  focused screen content      │
│                              │
└──────────────────────────────┘
```

Editors and detail views replace the content area, retain an explicit back
action, keep destructive actions separated, and preserve unsaved input across
configuration changes and process recreation.

Android Back follows the same hierarchy. If the software keyboard is visible,
the first Back dismisses it; the next Back closes the current editor before the
app can leave. Todo, event, and automation editors synchronously retain their
latest unsaved value when closed through system/predictive Back, an outside tap,
or the automation toolbar Back action. Discard is a separate, explicitly named
action; Save, archive, restore, and successful mutation acknowledgement clear
the corresponding draft only after the durable change has been queued. Todo
and event field edits cross the durable draft boundary before their updated
value is rendered, so rotation or process death has no debounce window in which
to lose the latest edit. Memory and skill editors use the same boundary: Back
preserves their latest draft, Save clears it only after queueing succeeds, and
Discard draft is the explicit destructive path back to Core's canonical value.
Profile text follows the same immediate persistence rule, while PIN edits are
kept exclusively in the Keystore-protected sensitive draft store; ordinary
draft storage and logs never receive the PIN value.

Pending OCR and QR reviews keep immutable capture metadata in their atomic
no-backup review file and the latest edited text in an immediate local-draft
overlay. Restoration combines both layers; Add or Discard clears both so an
obsolete review cannot reappear. File deletion is itself represented by a
durable cleanup marker before the editor closes. A missing or corrupt review,
storage rejection, or interrupted cleanup remains visible with an explicit
retry and resumes after process recreation rather than silently abandoning a
private file or looping on a stale active marker.

Tool-server drafts, including write-only replacement credentials, stay wholly
inside the Keystore-protected sensitive draft store. Every editor change is
persisted before display; Back preserves it, successful queueing removes it,
and Discard draft is the only non-save path that clears it.

Runtime, context, automation, memory-backend, and tool-permission settings use
that same lossless edit boundary. Each change is persisted before it appears;
successful queueing clears only the saved section while retaining unrelated
unfinished settings. Runtime API keys and the complete memory-backend draft
remain exclusively in the Keystore-protected store, never in ordinary drafts.

Text edits to Clara workspace files and user-selected Android documents also
cross a durable boundary before display. Phone-document drafts remain in the
protected store, and an unresolved external-change conflict is durable state:
recreation cannot silently rebase it or enable replacement without review.

Meeting-recording review titles use an immediate protected draft, including
valid intermediate blank text, before the bounded atomic metadata rename. A
successful matching rename, attachment staging, or explicit discard clears it;
a newer edit or failed rename remains recoverable after process recreation.
The pre-recording consent title is protected and restored by the same rule
until recording begins, permission is denied, or the user explicitly cancels.

The chat composer exposes the Android IME Send action. With a hardware
keyboard, Enter remains available for multiline prompts and Ctrl+Enter (or
Command+Enter) sends through the same durable queue path as the visible Send
button. Each accepted text edit is written to the conversation's durable local
draft before the field displays it; no debounce window can lose the latest
characters during immediate navigation, activity recreation, or process death.
Chat renames follow the same rule and reopen after recreation until Save or
Cancel. Rename, archive, clear, delete, compact, and stop never dismiss their
state or navigate away when the local durable queue rejects the operation.
Core-assigned and invalidated chat-session identities cross a synchronous local
commit before their live callback is presented. If Android rejects that
derived-state write, Clara still applies the authoritative server event in
memory but posts a private Chat recovery notice instead of silently pretending
the selection will survive process death.

Both user and Clara prose use the shared GFM renderer, but rendered content is
never granted device authority. A link accepts only an explicit HTTP or HTTPS
URL with an unambiguous host, shows the exact destination for confirmation, and
does not reach Android until the user chooses Open. Local, custom, pairing,
intent, file, content, telephone, mail, malformed, credential-bearing, and
oversized links are refused. Markdown images never trigger an implicit network
request; images enter chat through Clara's reviewed attachment pipeline.

## Complete feature surface

| Surface     | Required native workflows                                                                                                                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pairing     | Scan QR, open pairing link, validate expiry/key/Cloudflare endpoint, retry, unpair                                                                                                                                |
| Chat        | Create/select/rename/archive/clear/delete sessions, edit/resend/revert, structured messages, images, tools, forced skills, reactions, stream/reconnect, steer, stop, compact                                      |
| Capture     | Camera photos, document scan, QR, OCR review, voice notes, durable visible meeting recording with local box transcription, and per-session Android screen recording with private review and Clara upload          |
| Assistant   | Select Clara as Android's default assistant; invoke by the configured assist action; enter text or use on-device speech; include permitted visible-screen context; continue the same conversation in the full app |
| Calendar    | Month/agenda navigation, create/edit/delete events, all-day/time-zone/recurrence/duration/location/notes                                                                                                          |
| Todos       | Open/completed views, create/edit/complete/delete, due date, tags, drag ordering, dependency graph                                                                                                                |
| Overview    | Clara status, current run/activity, next events, due work, box health summary                                                                                                                                     |
| Profile     | View/edit owner label and PIN, view/edit Clara identity, browse and restore identity history                                                                                                                      |
| Files       | Browse, search, read/edit text, create folder/file, rename/move/delete, upload/download/share binary files                                                                                                        |
| Artifacts   | Browse metadata/previews, open/download/share, upload supported assets                                                                                                                                            |
| Memory      | Stats, search/filter/page, create/edit/delete/reinforce records, tags and metadata                                                                                                                                |
| Skills      | List/create/edit/delete/reset built-in skills with instructions and tool policy                                                                                                                                   |
| Settings    | Every user preference and safe device setting exposed by Core, validated before save                                                                                                                              |
| Connect     | Current route/sync state, paired devices, revoke device, copy diagnostics, re-pair                                                                                                                                |
| Diagnostics | Box/app versions, LLM/MCP/memory/disk/transport health, refresh and share a redacted report                                                                                                                       |

## Reliability contract

- The phone identity and saved box identity metadata survive upgrades and ordinary
  reinstall/restore behavior permitted by Android; secrets never enter logs,
  backups, screenshots, or unencrypted preferences.
- A pairing code is short-lived and single-use. The pairing deep link and QR
  carry the same payload and follow the same validation path.
- Tunnel is the only phone-to-box transport. The box pipe listens only on loopback
  behind its v4 Cloudflare service; QR payloads and saved pairing state contain no
  LAN, public-IP, hostname, discovery, or fallback endpoint.
- Android assist content is stored in the existing Clara chat envelope with
  provenance, stays collapsed in transcripts, and is always framed to Core as
  untrusted data. Password inputs, assist-blocked trees, secure screens, and
  content Android withholds are never bypassed. Speech recognition uses only
  Android's on-device recognizer; text remains available when it is absent.
- Provider deltas and temporary UI-cache updates are transactional. Mutations
  use stable idempotency keys until acknowledged; acknowledged provider payloads
  are not retained in the Android database.
- Background work follows Android lifecycle limits: foreground live sync only
  while the user is actively using it or explicitly requests it. Otherwise,
  WorkManager performs bounded network catch-up on Android's 15-minute minimum
  periodic cadence, plus a short one-time catch-up after the app leaves.
- Leaving the app stops the non-sticky live service and queues network-constrained
  catch-up. Unique WorkManager jobs retry with backoff, run at most four minutes,
  and use the same configured Cloudflare endpoint without starting a background foreground
  service.
- The live Pipe exists only while Clara is visibly active. Inactive delivery is
  exclusively WorkManager catch-up; it never starts a foreground service.
- Finished replies and proactive notices wait in Core's durable per-device queue
  until this installation syncs and acknowledges them. Inline replies enter the
  same crash-safe outbox as messages sent inside the app. Inline Reply, todo
  Done, and reminder Snooze cancel their source notification only after the
  phone has durably accepted the action. A blocked todo or rejected local write
  keeps the original notification. Retry and failure state is available when
  the user opens the relevant Clara surface; synchronization itself stays silent.
- Todo and calendar notifications are opt-in per item. Android schedules them
  locally, restores alarms and snoozes after reboot or app replacement, and
  offers Snooze plus Done for todos without keeping Clara connected.
- Dated todos retain their todo semantics in Calendar. An unfinished dependency
  disables completion there just as it does in Todos, names the exact blockers
  visually and to accessibility services, and cannot be queued through the
  Calendar action path until those prerequisites are complete.
- Pairing rejection, Tunnel failure, conflicts, and queued-change retries remain
  silent in the background and are shown only in Connect or the relevant screen
  when the user opens the app.
- Every database schema has forward migrations and recovery tests. App upgrades
  must preserve pairing, provider mappings, drafts, downloads, and queued work.

## Android assistant presence

Clara is a complete Android assistant-role provider, not an activity pretending
to be one. Android binds a deliberately lightweight `VoiceInteractionService`
entry process and creates the actual Compose conversation through its session
service only when invoked. The configured assist gesture or button opens that
session. Devices that expose the separate global voice-assist activity contract
for a headset or dedicated voice key are bridged back into the same selected
Clara session. Launcher shortcuts, the actions widget, and the Quick Settings
tile provide deliberate alternatives without keeping Clara connected.

The assistant session supports typed input and an explicit turn-based voice
conversation. Android's on-device recognizer provides partial and final
transcripts; the final transcript enters the same durable Tunnel chat path as typed
input. Completed prose replies use an installed offline Android voice, excluding
thinking, tools, and code, before a new discrete listening turn starts. The
microphone is closed while Clara reasons and speaks, speech can be interrupted,
and visible preparing, listening, waiting, speaking, and error states keep the
audio lifecycle legible. There is no network recognizer or network-voice
fallback.

The session accepts the system-provided `AssistStructure` and `AssistContent` as
bounded, provenance-labelled, untrusted context. Invisible, transparent,
password-like, and assist-blocked nodes are discarded; `FLAG_SECURE`, profile
policy, runtime permission denial, and any content Android withholds remain hard
boundaries.

An overlay interaction is durable across session-process recreation. Its unsent
prompt, permitted screen context, started-conversation marker, and exact Core
session identity are retained for one hour, cleared by explicit dismissal, and
moved into the full Chat surface when the user continues there. The handoff
preserves both an unsent first prompt and a follow-up to an active conversation.

Android can send Clara text, URLs, locations, images, audio, documents, and
contact cards. Text and selected-text actions enter Chat as untrusted external
context; content URIs are copied immediately into app-private durable staging so
their temporary Android grant is no longer required. `Ask Clara` is published
through `PROCESS_TEXT`. New chat, quick prompt, quick todo, agenda, and status
are available from both launcher shortcuts and the compact actions widget.

Core can also ask the phone to open a Clara workspace file or immutable asset.
This is a reviewed two-step action: the first local action downloads over the
authenticated Pipe into private storage, with a 512 MB cap, resumability,
SHA-256 verification, and atomic publication; the screen then shows the actual
filename, MIME type, and size. Only a separate Open action gives the selected
Android viewer a temporary read-only content URI. Downloading never counts as
execution, and Android reports denial, expiry, mutation, missing handlers, and
viewer failures through the durable per-device result queue.

Screen recording is a local, user-started chat capture. Android's consent dialog
is mandatory for every session and chooses the application or full display;
Clara cannot reuse the grant or initiate projection remotely. A private
foreground service records bounded H.264 video with visible pause, resume,
finish, and discard controls. Secure-content redaction remains Android's, and an
incomplete capture is deleted. A finalized MP4 is previewed before the user adds
it to the existing durable Clara upload queue. Screen recording is video-only;
audio recording remains a separate explicit authority.

Voice notes, meeting recordings, and screen recordings treat Discard as a
durable private-file transaction. A fsynced tombstone outside the recording
directory is written before recursive deletion begins, so a process death or
partial filesystem failure cannot resurrect content that the user discarded.
Failed cleanup remains visible in the existing recording strip with a retry;
startup consumes the same tombstone before considering any recording
reviewable or recoverable.

Staged file, artifact, shared-content, and chat-attachment uploads use the same
committed-deletion rule. Discard is serialized against foreground and
background transfer, writes a durable external tombstone before removing the
private staging directory, and permanently excludes that upload identity from
all transfer recovery. A partial cleanup remains visible as deletion work, not
as an upload that can be retried, until the private bytes are gone.
Cancelling an active transfer first commits a distinct cancellation state on
the phone. It survives process death, blocks every uploader, and is resolved
before ordinary uploads during both live and WorkManager Clara synchronization.
An acknowledged cancellation removes the staged bytes; a final publication
that won the race is retained as an authenticated completion receipt; an
unreachable box leaves a visible, retryable cancellation instead of reviving
or silently deleting the upload.

The Files surface also complements Clara's box workspace with persistent,
user-selected Android folders. Android's system folder picker defines each exact
tree; Clara requests no blanket storage or media permission. Provider identities
and unfinished text edits remain Keystore-encrypted on the phone. Read-only
grants stay read-only, every target is checked against its granted tree, and
unlink or unpair releases the persisted authority without deleting phone files.
Within the selected tree the native UI can browse, edit bounded UTF-8 text,
create, rename, delete, open, share, and send individual files through the
existing durable Tunnel workspace-upload path. Lost grants, external edits, provider
failures, and unfinished drafts remain visible and recoverable.

## Notification awareness

Notification awareness is disabled until the user enables Android's listener
access and Clara's own capture switch. The phone records app and channel labels
as configuration metadata after opt-in even when a notification is excluded;
this lets the user selectively include a sensitive, ongoing, or system channel
without first sharing that entire category. Excluded notification content is
not retained or queued. Clara's own notifications and group summaries never
become configurable capture sources or enter the history.

Sensitive messages and calls, ongoing notifications, and Android system sources
remain excluded by default. Global settings and explicit app or channel rules
show their effective scope in Phone access. Per-channel rules override app
rules; an explicit Include is consent for that exact source. Turning capture
off stops collection immediately, while revocation and history deletion remain
separate, legible actions.

Approved notification snapshots are delivered through the Keystore-encrypted,
crash-safe Tunnel outbox and retained by Core for the selected period. The phone
keeps an encrypted operational copy only while the Android notification is active
or its removal remains unacknowledged; acknowledgement deletes that copy. Posted,
updated, ranking-changed, and removed states
retain Android's visible application, channel, category, conversation, sender,
timestamps, grouping, ranking, progress, redaction, and actions without claiming
private app history. Core exposes searchable, correlated, grouped, prioritized,
and reminder-aware tools. Delayed or duplicate lifecycle delivery remains in
the audit history but can never roll back the current snapshot or resurrect a
removed notification. Every Android notification action requires a local
confirmation and executes only against the still-active notification instance.

## Messaging and calling handoffs

Clara complements the user's chosen messaging and Phone applications rather
than replacing either one. Message drafts use Android's standard `smsto:`
composer handoff and never request SMS, MMS, or RCS permissions. Supported
conversation replies use the exact active notification action Android exposed;
otherwise the user reviews the draft and sends it from their chosen app.

Calls have two deliberately distinct actions. Preparing a call opens the
system dialer with the exact resolved number, after local confirmation, and the
user presses Call there. Placing a call uses Android's standard call intent but
only after a dedicated screen shows the exact number, Android grants the narrow
runtime call permission, and a strong biometric authenticates the unchanged
request. The final execution boundary rechecks the command fingerprint,
expiry, pending state, mode, and permission before it can claim the action.
Contact names must first resolve to an unambiguous synchronized number. Clara
does not request SMS or call-log permissions, become the default dialer, replace
the in-call UI, or claim call-history access.

## Contacts and relationship knowledge

Contacts are an explicit phone capability, not a replacement address book.
Clara supports two scopes:

- **Selected contacts** uses Android's contact picker. Without broad Contacts
  permission, Android grants only the chosen contact's basic identity; Clara
  retains that identity and no undisclosed detail fields. The capability screen
  explains this boundary and offers the runtime permission only when the user
  asks for phone numbers, email, organization, birthdays, photos, relationship
  labels, or automatic refresh. Switching from all contacts to selected contacts
  starts with an empty selection and never carries the address book into it.
- **All contacts** requires `READ_CONTACTS`, observes provider changes while the
  capability is enabled, and synchronizes only the individually enabled fields.
  Revocation silently pauses provider observation while the server retains the
  last synchronized copy.

The phone retains only app-private provider lookup URIs, hashed provider identities,
source timestamps, selected/included flags, and display labels needed to reconcile
Android. Provider identifiers never enter the Pipe. Core receives stable opaque
UUIDs, one bounded initial snapshot, then incremental field-scoped upserts and
removals with provenance timestamps. It can search by approved names, endpoints,
aliases, and relationships; ambiguous references remain ambiguous. Potential
duplicates are proposals until the user explicitly links them to one person.

Contact creation, editing, and deletion are device-bound server commands. With
contact synchronization enabled and `READ_CONTACTS` plus `WRITE_CONTACTS`
granted, Android applies them silently through the native provider and returns the resulting provider
delta to Core; routine changes do not create prompts, toasts, or notifications.
Phone-side changes upload before server commands are applied, so the later server
command wins an offline collision. Disabling collection stops synchronization but
retains provider mappings and the server snapshot. Deleting contact data separately
removes the provider mappings and Core snapshot through the crash-safe outbox;
revoking the paired device purges its Core contact data.

## Verification contract

Every screen has pure state/reducer tests and Compose interaction tests. The
transport, pairing parser, certificate pinning, database migrations, sync,
outbox, Clara reconnect, file transfer, and redaction have unit and
integration tests. Instrumented tests cover process death, rotation, dark/light
theme, large text, TalkBack semantics, offline recovery, deep links, QR camera
denial, and upgrade installs. Release acceptance additionally requires Core's
full suite, protocol vectors in TypeScript and Kotlin, emulator end-to-end tests
against `clara.local`, and a signed APK smoke-tested on the target phone.

Run the literal replacement-install check on an explicit disposable emulator:

```sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-upgrade-install.sh
```

It installs a lower-version APK; seeds pairing, cached data, drafts, queued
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

The dedicated Contacts acceptance seeds a disposable Android provider record,
synchronizes every approved field over the production Cloudflare Pipe, verifies
the Core snapshot, then sends a real Core contact-create command back to Android
and proves that the provider write returns to Core:

```sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-contacts.sh
```

Finally, exercise the exact optimized, signed APK as a black-box application on
an explicit disposable emulator. This gate verifies that the non-debuggable
release pairs, navigates its primary and secondary UI, and exposes every native
destination after R8 optimization:

```sh
ANDROID_SERIAL=emulator-5554 ./scripts/test-release-clara.sh
```

On the physical phone, use the non-destructive signed-release gate. It replaces
Clara in place, keeps app data and the resulting pairing, and removes only its
temporary UI-automation helper. Set `CLARA_EXPECTED_PHONE_MODEL` to guard
against selecting the wrong attached device. Every release gate rejects pairing
payloads that expose a direct host and accepts only a Clara connection. The phone
gate also records the device page size and battery restrictions, proves the
live Cloudflare foreground service stops when Clara is inactive, verifies WorkManager
remains scheduled, waits five minutes for opportunistic work to settle, and
then requires a silent Core notification plus its acknowledgement to cross the
Cloudflare Pipe while the app remains closed. The default 45-minute deadline allows
Android's inexact 15-minute periodic schedule and OEM deferral without keeping
Clara connected:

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
refuses unsigned or unexpectedly signed output, requires Android 16 KB ZIP
alignment and at least `0x4000` alignment for every arm64 ELF load segment, and
writes the installable APK plus its SHA-256 checksum to `dist/`.
