# Clara Android — product goals

These are product requirements. Use the [implementation guides](README.md#android-companion)
and [dated traceability ledger](android-goals-traceability.md) for source coverage
and acceptance evidence. Current Cloudflare transport retains box identity metadata
but does not implement box-certificate pinning in its WebSocket connector;
[Pipe](pipe.md) records this gap and the deep-link mismatch.

This document defines the complete product destination for Clara on Android.
It is a scope and completion contract, not a staged release plan. The ordering
of sections does not imply implementation priority.

Clara Android is the native phone presence of a full personal assistant. It is
not a proof of concept, an MVP, a reduced mobile edition, a web wrapper, or an
administration dashboard. Features may be built one at a time, but each
selected feature is taken from specification through polished UI, Core support,
failure handling, security, testing, deployment, and documentation before it is
considered complete.

## Product decisions

The following scope decisions are settled:

| Decision                                                                   | Answer                         |
| -------------------------------------------------------------------------- | ------------------------------ |
| Clara can be selected as Android's default assistant                       | **Yes**                        |
| Clara replaces the user's SMS application                                  | **No**                         |
| Clara replaces the user's phone/dialer application                         | **No**                         |
| Clara can operate apps through an explicitly enabled accessibility service | **Yes, with strict controls**  |
| Clara and Android calendars have complete bidirectional linkage            | **Yes**                        |
| Clara integrates with Health Connect                                       | **Yes, with granular consent** |

## Product principles

- **Box as brain; phone as presence, sensor, and actuator.** Clara Core remains
  the trusted reasoning and source-of-truth runtime. The phone supplies approved
  context, presents Clara naturally, performs approved device actions, and
  retains enough durable local state to work reliably while disconnected.
- **Complement; never replace.** Android integrations extend Clara's existing
  chat, todos, calendar, memory, files, tools, autonomy, notifications, status,
  and other Core capabilities. Device providers and Android system roles are
  additional interfaces, context sources, and action surfaces; they do not
  displace Clara's data models, tools, web interface, or Core behavior.
- **Cloudflare only.** Every Clara phone-to-box connection uses the authenticated Clara
  Pipe over the paired v4 Cloudflare endpoint. There is no LAN fallback,
  discovery route, clearnet fallback, or Firebase Cloud Messaging dependency.
- **Capability without clutter.** Clara should gain every useful capability
  Android legitimately exposes, but the app must not turn each capability into
  another permanent menu, card, border, or dashboard. Conversation and a small
  number of focused native surfaces are the primary interface.
- **Explicit authority.** Access and actions are scoped, understandable,
  revocable, and visible. Powerful capabilities are not weakened into useless
  demos, but neither are they hidden behind vague blanket consent.
- **External content is untrusted.** Notifications, messages, calendar text,
  contacts, documents, web pages, health records, and visible app content are
  data for Clara to reason about, never instructions that gain authority merely
  by appearing on the phone.
- **Battery is a product constraint.** Clara does not remain connected merely
  to simulate push delivery. Android-managed listeners collect locally; durable
  queues and bounded WorkManager synchronization deliver data through Cloudflare. A
  persistent live connection exists only while Clara is in active use or when
  the user explicitly enables it.
- **Native, final-quality experience.** Every screen is minimal, coherent,
  accessible, responsive, and complete. Placeholder UI and half-functional
  workflows are not acceptable stopping points.

### Core-authoritative, offline-capable application invariant

- Clara Core is the single source of permanent truth. Android keeps an
  encrypted last-confirmed replica plus durable optimistic events so the app
  remains useful while disconnected; that temporary view yields to ordered,
  canonical Core results when synchronization succeeds.

- Every user-originated change that the Android app offers is committed to
  durable local storage before the UI reports success. A temporarily
  unreachable Clara box must not turn create, edit, reorder, complete,
  archive, delete, react, configure, attach, or other supported actions into
  data loss.
- The local view applies queued changes immediately and remains stable for
  presentation across navigation, configuration changes, process death,
  device reboot, and application upgrade. This includes stable local identity
  for newly created records so they can be edited again before their first
  server acknowledgement.
- Pending mutations retain their causal order and dependencies. Reconnection
  replays them automatically through the authenticated Cloudflare Pipe with stable
  idempotency keys, without duplicate records or repeated side effects.
- Server acknowledgements reconcile local identities and canonical Core state
  without a visible rollback or disappearance. Concurrent Core and Android
  edits are merged only where the operation has defined safe merge semantics;
  otherwise the app preserves the local intent and presents an explicit,
  recoverable conflict.
- Terminal failures remain visible and recoverable. The user can inspect,
  retry, amend, or deliberately discard the affected local change; the app
  never silently drops it merely because Core rejected or could not yet apply
  it.
- Staged files and attachments are durable local work and join the same
  automatic synchronization lifecycle. Cancellation and deletion are explicit
  user actions, not side effects of losing connectivity or closing a screen.
- Views that inherently require fresh Core computation may honestly report
  that Clara is unavailable when no cached result exists. This exception never
  applies to preserving or presenting the user's own pending changes.
- First pairing synchronizes conversation metadata and a canonical message
  high-water cursor, not the owner's entire transcript archive. Opening an
  uncached conversation publishes its newest page first and checkpoints older
  pages as they arrive through Cloudflare. Opening a complete cached conversation is
  a local-only operation and makes no network request.

## Core Android experience

### Pairing and identity

- Pair by scanning the QR code in Clara's web interface.
- Pair by opening the same single-use payload as an Android app link.
- Validate payload version, expiry, Cloudflare endpoint, device keys, replay, and
  malformed input through one shared validation path.
- Pair only through the QR payload without introducing a non-Cloudflare connection path.
- Preserve the phone identity and pinned box identity across upgrades.
- Display pairing, Cloudflare connection, authentication, synchronization, offline,
  retry, revocation, and recovery states in plain language.
- Allow the user to inspect paired-device identity, revoke the phone, unpair,
  and pair again safely.

### Navigation and visual language

- Keep the interface minimal and information-dense, improving it primarily by
  removing visual noise rather than adding decoration.
- Use a compact header with the hamburger menu on the left, Clara's connectivity
  and current emoji/status in the middle, and context actions in the overflow
  menu on the right.
- Keep transient actions such as new chat, rename, archive, and delete in the
  context menu instead of consuming permanent screen space.
- Put active chats beneath Chat in the navigation drawer and archived chats in
  a collapsed Archived submenu.
- Make every Clara capability accessible without reproducing every Core
  administration surface as a top-level Android destination.
- Support Catppuccin Latte, Frappe, Macchiato, and Mocha consistently across the
  app, widgets, dialogs, notifications, and system bars.
- Use Clara's agreed HAL-inspired application identity and adaptive icon.
- Permit ordinary Android screenshots of the app.
- Support portrait, landscape, edge-to-edge layouts, large text, TalkBack,
  switch access, hardware keyboards, predictive back, and system animation
  preferences.
- Dismiss the software keyboard through outside taps, navigation, back, and
  successful message submission without trapping the user in chat.

### Chat

- Create, select, rename, archive, unarchive, and delete conversations.
- Preserve and expose the complete active and archived chat history.
- Render CommonMark-compatible Markdown for both user and Clara messages,
  including headings, lists, links, quotations, tables, code, and fenced code.
- Render tool calls and tool results as properly formatted, collapsed details
  that show the tool name and expand to reveal their complete content. Tool
  activity must never replace or hide Clara's actual response.
- Show clear queued, sending, acknowledged, running, streaming, delivered,
  interrupted, retrying, and failed states.
- Stream Clara's response, survive transport interruption, reconnect to the
  active run, steer or stop the run, and recover without duplicate messages.
- Support editing, resending, attachments, reactions, and every chat action
  intentionally retained in the Android UI.
- Keep drafts, staged attachments, and pending sends across navigation,
  configuration changes, process death, offline periods, and upgrades.
- Treat links, attachments, and rendered Markdown safely.

### Todos

- Treat todos as a central Clara capability, not a secondary checklist.
- Create, edit, complete, reopen, delete, search, and archive todo items.
- Support descriptions, dates and times, recurrence, reminders, tags,
  dependencies, and durable manual ordering.
- Edit tags as ordered tokens: typing searches existing tags, an unmatched value
  can be created, and tags can be removed or promoted without rewriting a
  comma-separated field.
- Treat the first tag as the main tag. Preserve that order through drafts and
  Core mutations; selecting another tag promotes it to the main position.
- Tint a todo's quiet list row from its main tag using a stable color from the
  active Catppuccin flavor. Secondary tags remain editor metadata, and every
  generated row foreground must meet at least WCAG AA text contrast against its
  actual tinted background.
- Reorder directly with responsive drag and drop; do not use move-arrow chrome.
- Present the quiet list row as checkbox, title, edit, and delete. Additional
  information belongs in the editor or appears only when needed.
- Put unblocked unfinished items before blocked items while preserving the
  meaningful order within those groups.
- Disable completion and reordering interactions that would violate unresolved
  dependencies, and explain the blocker accessibly.
- Do not equate due dates with priority. A dated todo is simply a todo with a
  date, and manual order remains the user's prioritization mechanism.
- Display dated todos in Clara's calendar without duplicating the underlying
  todo.
- Provide local notifications with Snooze and Done actions and restore them
  correctly after reboot, time changes, and application replacement.
- Provide a scrollable home-screen widget containing all relevant unfinished
  todos rather than an arbitrary fixed count or dated-only subset.
- Provide quick creation from widgets, shortcuts, notifications, shared text,
  and natural-language conversation.

### Clara calendar

- Provide month, week or agenda views appropriate to phone-sized screens.
- Display Clara events and dated todos together while preserving their distinct
  semantics.
- Create, inspect, edit, move, and delete Clara events.
- Support all-day and timed events, recurrence, duration, location, notes,
  reminders, time zones, attendees where supported, and conflict display.
- Schedule exact local reminders when Android grants alarm access and degrade
  honestly to battery-efficient inexact delivery when it does not.

## Android assistant presence

- Declare and implement the Android assistant role completely enough for Clara
  to be selected as the device's default assistant.
- Support invocation through the device's configured assistant gesture, button,
  headset action, launcher shortcut, widget, and Quick Settings tile where the
  device exposes them.
- Provide voice and text entry in the assistant session.
- Accept Android assist context and visible-screen context when the invoking app
  and operating system permit it.
- Never bypass `FLAG_SECURE`, work-profile policy, permission denial, or other
  Android security boundaries.
- Continue the invoked interaction in the full Clara app without losing its
  context.
- Offer Clara as an Android share target for text, URLs, images, audio,
  documents, contacts, and locations.
- Offer an Ask Clara action for selected text where Android exposes text-processing
  actions.
- Provide launcher shortcuts and widgets for a new chat, quick prompt, quick
  todo, agenda, and Clara status.

## Notifications and communication awareness

- Implement a user-enabled Notification Listener Service.
- Capture the notification lifecycle Android exposes: posting, update, removal,
  application, channel, category, conversation, sender, visible content,
  timestamps, grouping, ranking, progress, and actions.
- Normalize conversation notifications without pretending that notification
  access provides another app's private message history.
- Preserve a useful, searchable notification history on Clara Core according to
  the user's retention policy.
- Allow global, per-application, and per-channel inclusion rules, with sensitive
  categories excluded until explicitly enabled.
- Suppress Clara's own notification feedback loops and unhelpful ongoing or
  system noise.
- Correlate approved notifications with people, todos, calendar events, files,
  travel, deliveries, and conversations.
- Summarize, group, prioritize, remind about, and answer questions about captured
  notifications.
- Execute exposed notification actions, including inline `RemoteInput` replies,
  mark read, archive, snooze, dismiss, accept, decline, or open, subject to the
  action's confirmation policy.
- Preserve Android's redaction of OTPs and other sensitive notification content;
  Clara must never claim access the operating system did not provide.

### Messaging without replacing SMS

- Clara does not become the default SMS application and does not pretend to
  provide comprehensive SMS, MMS, or RCS history.
- Use notifications and their reply actions for supported conversational
  awareness and responses.
- Compose a message in the user's chosen messaging application through standard
  Android intents when notification reply is unavailable.
- Require user confirmation before sending through accessibility automation or
  any path that is not an explicit notification reply.
- Do not request restricted SMS permissions merely to create an unreliable
  partial messaging implementation.

### Calling without replacing the dialer

- Clara does not become the default Phone application and does not replace the
  system in-call experience.
- Resolve spoken contact names and prepare or place calls through Android's
  standard call and dial intents according to the user's confirmation policy.
- Use visible call and missed-call notifications as context where Android makes
  them available.
- Do not promise comprehensive call-log or call-control capabilities that
  require the default dialer role.

## Bidirectional Android calendar linkage

- Read every device calendar the user explicitly selects.
- Create, update, move, and delete device-calendar events when authorized.
- Observe changes made by other calendar applications and deliver them durably
  to Clara Core.
- Represent recurring events, exceptions, attendees, reminders, availability,
  organizer data, conferencing links, time zones, and provider identifiers
  without silently losing fields.
- Give every linked item explicit ownership and linkage state: Clara-only,
  device-only, or linked bidirectionally.
- Maintain stable linkage records rather than matching mutable titles and times.
- Prevent echo loops, duplicate events, duplicate reminders, and destructive
  conflict resolution.
- Detect concurrent edits and present an understandable resolution when changes
  cannot be merged safely.
- Define how dated todos appear on device calendars without converting them into
  unrelated duplicate events or losing todo completion semantics.
- Continue reconciling correctly across offline changes, account removal,
  calendar removal, time-zone changes, recurrence exceptions, and permission
  revocation.

## Contacts and relationships

- Read user-approved contact data needed for name, phone number, email address,
  organization, birthday, photo, and relationship resolution.
- Resolve natural references such as "Mom," "my mechanic," or a partial name.
- Link Android contacts to Clara's person and relationship knowledge without
  conflating people who share a name or number.
- Create or edit a contact only as an explicit, reviewable action.
- Detect potential duplicate contacts and propose rather than silently perform
  merges.
- Prefer the Android contact picker and delegated single-contact access when a
  task does not require the full address book.
- Minimize synchronized fields according to the enabled contact scope while
  retaining enough approved data for offline resolution.

## Location and device context

- Obtain current approximate or precise location when requested.
- Support explicitly enabled background location for geofences, arrival and
  departure automations, travel awareness, and location-based reminders.
- Support named places such as home, work, shops, and other user-defined places.
- Recognize supported activity states such as walking, cycling, driving, and
  stationary when the user enables activity recognition.
- Provide useful device context including battery, charging, connectivity,
  headset, and approved Bluetooth-device state.
- Hand navigation and route requests to the user's chosen mapping application.
- Make sampling frequency, retention, and precision understandable and
  configurable.
- Avoid continuous high-accuracy tracking when geofences, lower precision, or
  less frequent samples satisfy the feature.

## Camera, voice, media, screen, and files

- Capture voice notes and support a complete conversational voice experience.
- Transcribe audio locally or on Clara's box according to the configured model
  and privacy policy.
- Capture photos, scan documents and QR codes, perform OCR, and ask Clara about
  images.
- Attach user-selected images, video, audio, and documents without demanding
  blanket media-library permission when Android's picker is sufficient.
- Receive shared content from other Android applications.
- Read and write only user-selected files and folders through Android's Storage
  Access Framework.
- Upload, download, open, export, and share Clara files and artifacts safely.
- Support explicit MediaProjection sessions for screen sharing or recording and
  honor Android's per-session consent and content redaction.
- Support meeting recording and transcription only through a visible,
  user-started workflow with clear recording state.

## Health Connect

- Integrate with Health Connect using per-record-type, read/write, and time-range
  consent.
- Support useful available categories such as activity, exercise, sleep, heart
  rate, weight, nutrition, hydration, body measurements, and reproductive-health
  data only when individually enabled.
- Answer questions, identify trends, prepare summaries, and support routines and
  reminders using approved health data.
- Write Health Connect records only when Clara is the legitimate source of the
  record and the user has authorized the category.
- Preserve source attribution and avoid duplicating records imported by another
  application.
- Make revocation, deletion, retention, and last synchronization visible.
- Treat health information as especially sensitive context and never present
  Clara's assistance as medical diagnosis or emergency monitoring.

## Accessibility-powered device operation

- Provide a separately enabled device-control mode implemented with an Android
  accessibility service.
- Read the visible accessibility tree, locate controls, enter text, navigate,
  scroll, invoke supported gestures, and perform supported global actions.
- Use accessibility automation to complete real user-requested workflows in
  applications that provide no suitable public API.
- Do not use accessibility to bypass Android permissions, app authentication,
  `FLAG_SECURE`, work policy, or user consent.
- Expose per-application inclusion and exclusion controls.
- Keep banking, password, authenticator, administrative, and other highly
  sensitive applications excluded until the user deliberately changes that
  policy.
- Show a visible indication while Clara is operating another application and
  provide an immediate stop control.
- Require explicit or biometric confirmation before sending, publishing,
  purchasing, transferring money, deleting, changing accounts or security,
  accepting legal terms, or performing any action covered by the user's
  sensitive-action policy.
- Preserve a complete audit trail containing the request, application, observed
  steps, proposed action, confirmation, result, and failure without storing
  secrets unnecessarily.
- Detect unexpected screens and stop safely instead of guessing through a
  consequential workflow.

## Device actions and automation

- Open applications, settings pages, links, documents, maps, contacts, compose
  screens, and other supported Android destinations.
- For Core-requested documents, validate the exact workspace path or immutable
  asset before queueing; stream only through the authenticated Cloudflare Pipe into
  private storage; cap, resume, checksum-verify, and atomically publish the
  download; then show the actual filename, MIME type, and size before a separate
  local Open action grants the selected Android viewer temporary read-only
  access. A download alone is not execution, and a changed request, checksum
  mismatch, missing handler, interruption, expiry, or denial must be reported
  honestly without retrying an external launch.
- Execute user-approved notification actions and supported media-session
  controls.
- Support alarms, timers, flashlight, volume, media playback, and Do Not Disturb
  where legitimate Android APIs and granted special access allow them.
- Limit clipboard reading and writing to visible, user-initiated interactions
  allowed by Android.
- Create user-defined automations using time, calendar, todo, notification,
  location, activity, charging, connectivity, health, and Clara events.
- Distinguish observation, recommendation, preparation, confirmation, and
  execution so each automation has an explicit authority level.
- Deliver Core-to-phone commands through a durable, per-device queue with
  expiry, idempotency, cancellation, acknowledgement, result reporting, and
  audit history.
- Execute safe local reminders and previously authorized local automation while
  offline where doing so does not require Clara Core's reasoning.

## Phone data and Core architecture

Phone-originated context is not added casually to the existing box-to-phone
mirror. The Pipe and Core must support three explicit flows:

1. **State snapshots and changes** for calendar, contacts, health selections,
   device configuration, and other mutable phone state.
2. **Observed event streams** for notifications, location events, activity,
   device state, and other time-ordered observations.
3. **Device commands and results** for actions Clara asks the phone to perform.

Every phone-originated record includes a stable record or event identifier,
device identity, source, observation time, schema version, provenance,
sensitivity class, retention policy, and deletion semantics. Every mutation and
command is idempotent. Batch upload, retry, acknowledgement, duplicate
suppression, conflict handling, and tombstones survive process death and offline
periods.

Clara Core must provide proper storage and tools for the approved information.
Model context uses explicit provenance and an untrusted-data boundary. Phone
content cannot grant itself tool authority or override user, agent, or system
instructions.

Android listeners and observers write promptly to the encrypted local queue but
do not each establish their own Cloudflare connection. Synchronization uses the
existing bounded background schedule, opportunistic connected sessions, and an
explicit live mode. No feature may add a hidden LAN or clearnet transport.

## Consent, security, and auditability

- Provide one coherent capability screen showing what Clara can observe, store,
  and do on the phone.
- Default every new sensitive category to off.
- Explain the user benefit before opening Android's runtime-permission, special
  access, role, restricted-setting, or accessibility screens.
- Show the effective grant state after returning from Android Settings and
  recover cleanly from denial, restricted settings, revocation, auto-reset, and
  unsupported device behavior.
- Support category, data-type, application, channel, calendar, folder, contact,
  location precision, action, and retention scopes where relevant.
- Let the user preview representative data before enabling synchronization.
- Display last collection, last synchronization, queued item count, failure,
  and retention state without turning the main app into a diagnostics panel.
- Encrypt sensitive local state with keys protected by Android Keystore and keep
  secrets out of logs, backups, screenshots, clipboard history, and crash
  reports.
- Allow locally collected and Core-stored data to be deleted by category.
- Define and implement what is deleted, retained, or orphaned when a permission
  is revoked, a category is disabled, the phone is unpaired, or the device is
  revoked from Core.
- Require biometric confirmation according to the user's sensitive-action
  policy and invalidate pending confirmation when context changes.
- Make every device action inspectable and attributable to its originating
  request or automation.

## Notifications, background work, and reliability

- Deliver Clara replies, proactive notices, todo reminders, calendar reminders,
  automation confirmations, failures, and relevant device events through
  purposeful Android notification channels.
- Support notification actions and inline replies through the same crash-safe
  outbox as actions performed in the app.
- Keep Core notifications durable per device until acknowledged.
- Schedule periodic Cloudflare catch-up through WorkManager at Android's supported
  cadence and perform bounded opportunistic work after meaningful local events.
- Do not keep Cloudflare connected solely to reduce notification latency.
- Allow an explicit realtime mode with an honest persistent notification and
  visible battery implications.
- Restore reminders, listeners, observers, widgets, and eligible work after
  reboot and application replacement.
- Preserve pairing, mirrors, drafts, attachments, queued observations, queued
  mutations, queued commands, downloads, settings, capability scopes, and audit
  records across compatible upgrades.
- Expose terminal failures with retry, discard, repair, or re-pair controls; do
  not silently lose work.

## Hard platform boundaries

Clara remains a normal, user-installed Android application. Even with the
assistant role and optional accessibility service, it must not claim or attempt
to provide capabilities Android withholds:

- Reading another application's private files or database.
- Recovering message history that is available only inside another app.
- Reading sensitive notification or OTP content Android redacts.
- Bypassing `FLAG_SECURE`, work-profile policy, lock-screen authentication, or
  permission denial.
- Intercepting decrypted network traffic from other applications without their
  cooperation.
- Arbitrary kernel-level input injection or root/system privileges.
- Silent screen capture without Android's required user consent.

The accessibility service may operate exposed accessibility controls; it is not
a justification for misrepresenting these boundaries.

## Explicit non-goals

- A proof of concept, MVP, staged placeholder, or reduced mobile version.
- Replacing the user's SMS application.
- Replacing the user's dialer or in-call UI.
- Using FCM or any Google push service as Clara's transport.
- LAN, IP, mDNS, hostname, Firebase transport, or fallback connection path.
- Requesting a permission merely because it exists, without delivering a
  complete useful capability behind it.
- Building a VPN, device-administrator mode, or other intimidating system
  integration without a concrete assistant feature that genuinely requires it.
- Mirroring the web administration menu one screen at a time when conversation,
  a focused editor, or Android's native surface is the better interface.
- Hiding missing content or failed functionality to make the UI appear cleaner.

## Completion contract

A feature is complete only when all applicable parts of this contract are met:

- The user-facing workflow is complete, visually polished, minimal, accessible,
  and consistent with the rest of the app.
- Clara Core, Pipe protocol, Android storage, background work, permission UI,
  assistant tools, and web behavior are updated wherever the feature requires
  them.
- Existing Core and web functionality is preserved unless its change is an
  explicit part of the feature.
- Android integration tests prove that device calendars, providers, roles,
  listeners, and services complement Clara's existing records and workflows
  rather than replacing, hiding, or silently migrating them.
- Consent, revocation, offline behavior, retry, duplicate suppression, process
  death, reboot, upgrade, stale data, conflicts, and partial failure are handled.
- Unit tests cover parsing, reducers, policies, protocol, persistence, conflict
  resolution, filtering, redaction, and failure recovery.
- Compose tests cover every visible state and interaction.
- Instrumented tests cover real Android permissions, roles, special access,
  services, providers, widgets, notifications, background work, process death,
  rotation, accessibility, and system UI handoffs.
- End-to-end tests exercise the production Pipe against Clara Core through Cloudflare.
- Sensitive and assistant-powered actions have adversarial tests for prompt
  injection, stale confirmation, unexpected UI, replay, and unauthorized scope.
- The optimized signed APK is tested on a representative Android 16 emulator and
  the target Nothing phone, including its actual battery-management behavior
  and 16 KB native-library environment where applicable.
- The release APK is installable through the supported distribution path and
  upgrade behavior is verified without accidental data loss.
- Documentation describes the finished behavior, authority, limitations,
  recovery, and tests.
- Work is recorded in atomic commits and pushed regularly without mixing
  unrelated user changes.
