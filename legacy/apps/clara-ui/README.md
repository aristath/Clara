# Clara UI

Clara uses native Go pages, Alpine controllers and locally built browser modules.
The chat page uses a black canvas with the font stack
`'IBM Plex Mono', ui-monospace, SFMono-Regular, Consolas, monospace`.
A floating menu button opens active chats followed by archived chats on the left.
Core’s existing profile/PIN login is used when signed out. There is no header
or placeholder content. A compact 44px system strip sits below the composer.

`templates/layout.html` owns the document; `templates/pages/chat.html` composes
`templates/components/menu.html`, `templates/components/composer.html`, and the
native message renderer in `templates/components/messages.html`. Each
component keeps its markup, inline styles, and behavior together.

`templates/components/button-style.html` supplies shared button spacing, borders,
44px minimum height, focus, hover and disabled states. Ordinary buttons default
to blue; use `button-green` for positive actions, `button-red` for destructive
actions, and `button-amber` for caution. `button-blue` explicitly selects the default.
Links presented as buttons use `class="button"` with the same optional color classes.
Specialized icons, previews and inline controls use `button-plain` to retain their
geometry. Action menus retain borderless rows and use the same semantic colors.

The composer includes multiline input, Enter to send and Shift+Enter for a new
line, camera/photos/file attachments (also paste/drop), removable previews,
emoji completion, slash commands and enabled skills, Send/Stop, queued sending,
failed-send retry, and New thought. Listening can be enabled for a chat from the options menu, with wake-word and
always-on modes in Chat settings. The composer shows owned microphone status,
pause/resume, live transcripts, and microphone/playback meters while audio is active.
The selected listening chat keeps its foreground lease while browsing other chats;
hidden pages release it.
Layouts use intrinsic sizing: grids fit as many readable cards or fields as their container allows,
and list/detail panes wrap when their preferred content widths no longer fit. All pages use the
available width except the chat transcript. Files, Skills and Settings lists grow with their content;
Desktop fills the available viewport. The media library has no fixed column count.
There are no CSS media queries or screen-size layout switches.

Non-chat pages report background work through `x-background-activity`. The system bar shows a small
spinner while page work, navigation or reconnection is pending. Routine progress announcements stay
available to assistive technology without adding rows to the page. Activity is counted across nested
sections and released when navigation removes them.
Three-dot action menus open beside their triggering button, above or below according to
available space. The shared `x-action-menu` directive keeps menus within the viewport,
allows scrolling when needed, and handles outside-click dismissal and focus restoration.
Forms and confirmations keep their existing dialog layout.
The chat toolbar has a plus icon beside its options button for creating a new chat.
Its actions include archive/unarchive, new chat, rename/delete/clear, private
chat protection and unlocking. The settings dialog has per-chat reasoning and
advanced tools, temperature, model selection, context usage, and device notifications. Browser push reuses the existing registration
and background worker; Android uses the existing native bridge. Registration
retries after connection failures and can be disabled on this device. The context inspector shows last-sent/current-preview requests and
exports JSON. The sidebar offers the same session actions and unread indicators.

The transcript follows the existing chat presentation: right-aligned user
bubbles, plain assistant replies, compact activity disclosures and tool receipts,
Markdown typography, and image thumbnails. Selecting a message exposes Edit,
Resend, Revert, and Cancel; completed assistant messages have reactions. History
changes use the canonical replacement response and retain attachments when
resending. Failed edited sends stay in the existing retryable outbox.

Messages stream through the same shared client as the existing UI. Drafts and
unconfirmed sends are kept in tab storage; retry keeps the same request ID.
Opening an accessible chat also queues background compaction; transient failures
retry without blocking the chat. The document scrolls as chat history grows; the composer stays above the system
strip. Streaming follows the latest reply only while the reader stays within
48px of the page bottom. Routine activity uses a reserved single-line strip so memory preparation, processing,
connection updates, and notices do not shift the conversation. Errors retain their details and retry actions.
Replies covered by the composer are not marked read. The context counter uses the smaller
of the configured limit and the model's reported capacity when both are available.

Message presentation reuses the existing UI's framework-independent helpers:
reasoning/activity grouping, Markdown, native tool receipts, tool status, canonical
snapshot merging, steer splits, stream reconnection, visible read receipts, and
the speech PCM decoder. Retained helpers have one implementation under `src/`, including `src/browser`. The message component owns its DOM and preserves open disclosures,
inline controls, and media while streaming updates arrive. Media previews include
metadata, generation prompts, download/regeneration/display actions,
editing, and deletion. Audio supports browser playback and Play/Stop on Clara.
Direct `play_sfx` calls have deliberate replay, loop and stop controls.
A shared live subscription supplies activity and reconnect updates. Connection
feedback appears while connecting or reconnecting, and read changes from other
devices refresh unread badges even during an in-flight sidebar request. Recall warms
on opening a chat, with retry status. Locking a chat hides its loaded content and
closes its inspector/viewer.

The system strip shows subconscious activity, GPU/CPU temperature, and RAM use.
Critical temperature and memory readings take priority in the collapsed summary.
Tap it for every GPU/CPU/RAM reading, stale-data status, and the existing GPU
Turbo control. The primary account can open the native subconscious inspector
for recorded thinking, execution/jobs/results, saved requests and the existing
subconscious/autonomy toggle. Private inspector data is fetched only on opening,
kept out of browser storage, and cleared when closed or access is revoked.

The Calendar link in the menu opens `/calendar`. It keeps the existing agenda of
events and dated todos, with past items hidden until requested. One options button
opens event creation, date-range browsing, all stored events, and calendar sync.
The editor supports inclusive all-day dates, imported timezones, birthdays without
a year, reminders, full recurrence filters, additional/excluded dates and rules,
and occurrence replacements. Series and occurrence edits preserve provider
metadata and unrelated exceptions. Date previews use Core's existing Go engine.

Drafts and unconfirmed saves are retained per profile in tab storage. Interrupted
writes are checked against saved records before retrying, and partial reads keep
healthy loaded rows until the source recovers. `check-calendar.mjs` exercises the
real native page with fixture APIs and Go-backed date previews, without changing
saved events or contacting calendar providers.

The TODOs link opens `/todos`. Open, completed, and lazily loaded archived lists
keep the existing search, tag colors, dependency tree, completion rules, and
pointer/keyboard reordering. A row's title opens editing; its options include
archive/restore and confirmed deletion. The phone sheet supports details, tags,
priority, dependencies, due dates, reminders, and the shared recurrence editor.
Drafts and unconfirmed writes are retained per profile. Recovery checks saved
records before allowing another attempt. `check-todos.mjs` exercises the native
page against an isolated Go-backed store, including lost save responses and
recurring completion, without modifying the user's todos.

## Development and verification

Run `npm run dev` from the repository root. The Go application serves the UI at
its configured `server.hostname`/`server.port` (normally port 3000), and the same
launcher supervises the retained Go execution owner. HTML edits appear on refresh;
native browser modules rebuild automatically. Run `npm run core:build` after Go
changes; the development launcher observes the rebuilt binary.

Production uses `bash scripts/build.sh all && .bin/core --run` (the npm aliases
remain conveniences). The build ships the native assets
and templates alongside the native Core and retained execution binaries. Existing
`/app/*` URLs redirect to native destinations. There is no React application or
separate frontend development server.

`npm run ui:check` runs all native checks against disposable UI hosts and isolated
API fixtures. These checks are included in the explicit end-to-end gate. Real API,
chat execution, private-session, paired-phone and terminal/desktop transport tests
also run through the public Go host and its retained native execution owner. These
fixtures do not use production data or request real model inference.

Memory administration opens Songya on the browser hostname, port 8664, in a new
tab. Clara retains the automatic-recall invocation switch and Songya service URL.
Songya owns embedding/storage configuration, retrieval counts/thresholds/type
filters/connection traversal and records.

Settings sections have their own URLs under `/settings/`, with `/settings` opening
`/settings/runtime`. A wrapping tab bar links Runtime, Sound library, Model templates,
Identity, Automation, Memory, Compaction, Tools, and Raw. Section navigation retains
in-memory edits and supports direct links, reload, keyboard navigation, and browser
Back/Forward. Leaving Settings continues to protect unsaved drafts.

The existing theme preference key and mobile authentication protocol identifiers
are persisted contracts, not frontend dependencies. They are retained so UI
retirement does not reset preferences or require phones to pair again. Historical
`/app/*` conversation links remain redirects to native pages.

Core owns authentication, profile and domain API admission. Native API requests
carry the advisory loaded-profile guard, and stale-profile requests are rejected
before side effects. Private owner calls remain on mode-0600 Unix sockets. UI
hosting adds no application state writer or background worker.

Alpine.js 3.17.5 is served locally from `web/vendor/alpine.min.js`. It is the
unmodified `dist/module.esm.min.js` distribution from the published `alpinejs`
package, with its MIT license alongside it. No CDN connection is needed.
