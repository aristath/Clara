# Clara UI

The replacement UI is developed here, separately from the existing React app.
The chat page uses a black canvas with the font stack
`'IBM Plex Mono', ui-monospace, SFMono-Regular, Consolas, monospace`.
A floating menu button opens active chats followed by archived chats on the left.
Core’s existing profile/PIN login is used when signed out. There is no header
or placeholder content. A compact 44px system strip sits below the composer.

`templates/layout.html` owns the document; `templates/pages/chat.html` composes
`templates/components/menu.html`, `templates/components/composer.html`, and the
native message renderer in `templates/components/messages.html`. Each
component keeps its markup, inline styles, and behavior together.

The composer includes multiline input, Enter to send and Shift+Enter for a new
line, camera/photos/file attachments (also paste/drop), removable previews,
emoji completion, slash commands and enabled skills, Send/Stop, queued sending,
failed-send retry, and New thought. Listening can be enabled for a chat from the options menu, with wake-word and
always-on modes in Chat settings. The composer shows owned microphone status,
pause/resume, live transcripts, and microphone/playback meters while audio is active.
The selected listening chat keeps its foreground lease while browsing other chats;
hidden pages release it.
One floating top-right options button opens a bottom sheet on phones and a
compact popover on desktop. Its actions include archive/unarchive, new chat, rename/delete/clear, private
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
retry without blocking the chat. Streaming follows the latest reply only while
the reader stays within 48px of the bottom. The context counter uses the smaller
of the configured limit and the model's reported capacity when both are available.

Message presentation reuses the existing UI's framework-independent helpers:
reasoning/activity grouping, Markdown, native tool receipts, tool status, canonical
snapshot merging, steer splits, stream reconnection, visible read receipts, and
the speech PCM decoder. Shared helpers remain the single implementation used by
both UIs. The message component owns its DOM and preserves open disclosures,
inline controls, and media while streaming updates arrive. Media previews include
metadata, generation prompts, NSFW reveal, download/regeneration/display actions,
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

```sh
npm run ui:dev
```

Run that command from the repository root and open **http://localhost:3001**.
HTML component edits appear on browser refresh. Shared TypeScript helpers are
bundled by `npm run ui:assets` into the ignored `web/generated/` directory;
rebuild those assets after editing their source. Restart the UI server after
changing Go code or `config.json`.

In another terminal, start the local API from the repository root:

```sh
npm run ui:core
```

Memory administration belongs to Songya. The Memories link opens the current
browser hostname on port 8664. Songya supplies storage and embedding configuration;
Clara's Memory settings control the six recall policy fields.

Core uses the workstation's configured model through its local inference router;
the selected model must have its weights available. A healthy model catalogue
alone does not prove that a particular model can answer a request.

With the UI server running, `npm run ui:check` runs browser checks using mocked
API responses; it does not send messages to the model.

This uses `~/.clara` and its configured model. It binds Core to `127.0.0.1:3000`
with scheduled/background services paused, so copied autonomy runs, automation
schedules, and calendar sync do not run during UI development. Normal Core
startup remains unchanged. Restart this command after editing backend code.

`config.json` sets the listening address and the local Core URL. `/api/` requests,
including streaming responses and WebSocket upgrades, are proxied to Core on
port 3000. Cookies and the browser's original Host and Origin are preserved.
Core keeps ownership of authentication, permissions, application data, and jobs.

The native host reuses Core's shared proxy and upgrade-aware server lifecycle.
It reads the existing `~/.clara/shared/service-auth.json` credential for verified
local assertions; missing credentials leave those assertions disabled. Isolated
fixtures supply their own `serviceAuthPath` in `config.json`. The private Node
preview runs in legacy proxy mode and remains the sole execution/store owner.
Shutdown closes upgraded connections before draining HTTP requests. Paired-phone
requests retain the advisory expected-user guard while privileged service/proxy
headers continue to be stripped.

`ui:dev` starts only the UI server. It does not start Core or its background
workers, load models, or connect to the production instance. Chat requests start
the existing chat queue on demand; scheduled autonomy stays paused.

Alpine.js 3.17.5 is served locally from `web/vendor/alpine.min.js`. It is the
unmodified `dist/module.esm.min.js` distribution from the published `alpinejs`
package, with its MIT license alongside it. No CDN connection is needed.
