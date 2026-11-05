# Remaining native UI migration

Reference: `apps/clara-web/src/shell/nav-items.ts`, `App.tsx` and each route's
components/client calls. Preserve the existing Chat, Calendar and TODO pages.
Work on the existing `feat/ui-refactor` branch. Local lockfile edits and runtime
files are outside this migration.

| Item            | State                 | Parity and review evidence                                                                                                                                                 |
| --------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview        | Complete (`31170cf2`) | LLM Healthy/Offline, selected model/fallback, active user, singular/plural profile count, connected indicator, loading/error/retry, 15-second refresh; phone/desktop.      |
| Profile         | Complete (`5e911783`) | ID/name/PIN editing, reveal/validation/dirty state, interrupted-write retention, profile-safe saves, active-profile label and logout.                                      |
| Playbooks       | Complete (`c69562f3`) | Native editor, metadata/file CRUD and core fallback, validation, configured reasoning and live run/reconnect/stop; parity, recovery, profile and responsive checks passed. |
| Runs            | Complete (`c88a93a7`) | 80 recent runs, details/200 events, 5-second refresh, exact-run Stop, typed Retry, recovery/profile/layout checks.                                                         |
| Desktop         | Complete (`dbad90aa`) | Remote display/input, UTF-8 clipboard/drafts, fullscreen, access/connection recovery and cleanup; native and predecessor checks passed.                                    |
| Files           | Complete (`19276fbd`) | Workspace navigation/sorting, previews/protected editors, file actions, upload/draft recovery, profile and responsive checks.                                              |
| Media library   | Complete              | Library/filter/pagination, all asset actions/previews, schema-driven generation, references/identities/adapters and live creation jobs.                                    |
| Memory          | Pending               | Include editor, recall tester and settings.                                                                                                                                |
| Skills          | Pending               | Include editors and enabled state.                                                                                                                                         |
| Settings        | Pending               | Inventory every section and nested editor.                                                                                                                                 |
| Connect         | Pending               | Include connection and device workflows.                                                                                                                                   |
| Diagnostics     | Pending               | Include every inspector and diagnostic action.                                                                                                                             |
| More/navigation | Pending               | Vertical navigation and legacy redirects; global terminal with sessions, hide/reopen, keyboard tabs, resizing and live I/O.                                                |

For each item: predecessor checklist → implementation → parity review/fixes until
clean → implementation review/fixes until clean → browser verification → atomic
commit. Review actual behavior, accessibility, profile isolation, stale responses,
failed reads/writes and recovery. Keep fixtures isolated from user data.

At completion: integration checks, push branch, idle-gated local rebuild/restart,
and one running-revision/authentication/API/served-asset verification. Do not mark
the goal complete until all rows and the final verification have current evidence.

## Overview evidence

- Parity review: all fields, health/fallback semantics and refresh/error states from `Overview.tsx` are covered. No remaining gaps found on the second pass.
- Implementation review: profile responses are revalidated before display; failed reads retain explicitly stale healthy data; timers/listeners are cleaned up; native bindings use text rather than HTML. Fresh review found no remaining issues.
- `node apps/clara-ui/scripts/check-overview.mjs`: real isolated Go UI server plus browser checks, 320px/390px/1280px layouts, polling, loading, failure/retry, profile races and sign-out, no user-data writes.

## Profile checklist and review

- Reference `Profile.tsx` plus `ProfileSwitcher.tsx`: ID, PIN/default status, name trimming, unchanged/empty/mismatched PIN save guards, four numeric digits, confirmation/reveal, canonical success clearing, error retention, current-profile label and logout.
- Browser checks cover reload/name drafts, failed/lost replies without automatic write replay, PIN kept out of browser storage, stale save replies, profile switches and logout failure/success, 320px/390px/1280px layouts.
- First parity review added the global current-profile name/logout control. Implementation review added a server-side expected-profile guard and corrected the menu label to use the active profile rather than the first listed user. Fresh parity and implementation review passes found no remaining gaps or issues; focused browser and server guard tests passed.

## Playbooks predecessor inventory

- `Playbooks.tsx`: list/count, invalid/valid groups, names/IDs/tags/invalid messages; initial selection; new/delete confirmations; refresh and 20-second polling paused during runs; unsaved selection guard; loading/error/empty states.
- `FolderPlaybookEditor.tsx`: metadata name/description/tags/positive timeout/cwd with trimming/null removal and unknown-key retention; raw playbook.json repair; protected files editable but not deletable; file list/language/default playbook.js selection, per-file drafts and dirty markers, create/delete confirmation, save/error retention.
- `CodeEditor.tsx`: CodeMirror basic setup, language hints/detection including Markdown embedded code, search, history, folding, line numbers, wrapping, dark theme, document switches, read-only running state, cursor retention on same-document updates, editable fallback if initialization fails.
- Run: configured reasoning choices/default/remembered choice, hidden when no levels; native typed JSON inputs via shared parser; Run/Stop, dirty/invalid guards, canonical cancellation/errors; shared WebSocket receipt/reconnect client, shared event reducer/reader, log and live output with scrolling, cleanup without cancelling accepted runs.
- Plan: native options sheet for actions; compact selection control on phones; separate metadata/files/run sections; standalone CodeMirror element reused by later editors; share existing metadata normalization and run logic with React.

### Playbooks review and verification

- Implemented `/playbooks`, grouped selection/counts, metadata and raw-file editing, drafts, protected files, native options dialog, validation, new/delete actions, configured reasoning/typed inputs and live run/stop/reconnect using the existing WebSocket receipt client and event reducer.
- Extracted metadata normalization for both UIs; native lazy CodeMirror preserves typing, document ownership, syntax, undo/search, read-only state and editable fallback. Tags containing commas remain intact.
- Parity review found and fixed Run disabled-state coercion, reactive dirty/save markers, file creation selection, selected-detail refresh, settings failure isolation and independent file-list retry. Fresh comparison against Playbooks, FolderPlaybookEditor and CodeEditor found no remaining capability gaps.
- Implementation review fixed stale reads after saves and selection changes, expected-profile checking before side effects, interrupted file/metadata/create replies, uncertain run-start recovery without replay, failed Stop retention, duplicate cancellation logs, stream closure without a final status, accepted receipts with unavailable replay, and preservation of unreadable draft records. A fresh implementation pass found no remaining concrete issues.
- `check-playbooks.mjs` passed using real Go definitions in temporary directories and controlled auth/live fixtures: full CRUD and core fallback/protection, unknown metadata and normalization, persisted drafts, lost replies with no automatic duplicate writes, damaged-record retention, stale reads, profile-switch races, settings/file-list partial failures, reasoning and inputs, run/reconnect/stop, keyboard tabs and 320/390/1280px layouts. Phone and desktop screenshots inspected.
- `check-editor.mjs`, `check-native-scripts.mjs`, Overview, Profile and sidebar/voice browser regressions passed. Focused server/profile-scope and predecessor Playbooks suites: 13 tests passed. Editor, Playbooks and native-script checks are included in `ui:check`.
- Required repository commit gate runs with this commit. Push/restart waits for completion of all remaining menu items and final integration checks.

## Runs predecessor inventory

- `Runs.tsx`: 80 recent runs, default/explicit selection, title/reference/status/error/timestamps; refresh and 5-second list/detail polling; loading/error/empty states.
- Details: kind/reference/status, error and summary, original inputs, up to 200 ordered events with event type/date and shared payload text selection or JSON fallback; scrollable history/events.
- Actions: Stop a running chat or playbook; Retry finished playbooks using original inputs and reasoning effort; mutation progress/notices, refresh after actions. Shared helpers extracted for event text and status colors.
- Native layout: vertically stacked history/details on phones, split desktop view, secondary actions in the standard options sheet. Review exact-run cancellation, profile boundaries, interrupted starts, stale reads and partial failures.

### Runs review and verification

- Native `/runs` retains the predecessor's list/default selection, dates/reference/status/error, detail summary/inputs/events, payload text/JSON fallback, 80/200 API limits, five-second polling, Stop and Retry with original inputs/reasoning. Shared event/status helpers serve both UIs. Phone history/details stack; desktop splits the panes; actions use the existing options-sheet pattern.
- Parity review checked the complete predecessor route and client calls; loading/empty and independent list/detail failure states retain healthy snapshots. Fresh parity review found no remaining gaps.
- Implementation review fixed same-run and changed-selection stale detail replies, stale reads after actions, clipped mobile row dates, accepted-start uncertainty, and clearing earlier retry intent only after a new start was attempted. Profile-scoped requests and auth rechecks prevent switched-profile reads/writes. Unknown retry outcomes survive reload without replay and can be acknowledged after checking history.
- Security/cancellation review fixed existing Runs API disclosure of private caller playbooks using the shared access predicate. Exact-run cancellation is passed through both UIs and the shared API client so an old selected record cannot cancel a newer run. Private/mismatched run cancellation is rejected before side effects. A fresh implementation pass found no remaining concrete issues.
- `check-runs.mjs` passed isolated real-native-server/browser checks for every display/action, polling, text/JSON events, list/detail failures, overlapping reads, exact chat/playbook Stop and failed Stop, typed inputs/reasoning on Retry, interrupted starts and failed preflight retention, profile-switch races/signout, dialog focus/Escape, complete row content and 320/390/1280px layouts. Phone/desktop screenshots inspected.
- Targeted API/access/cancellation and existing client suites: 22 tests passed; native template script lint, TypeScript/shared checks and Playbooks browser regression passed. Runs is included in `ui:check`; the required repository gate runs with this commit.

## Desktop predecessor inventory

- `Desktop.tsx`, `Desktop.css`, Guacamole loader: explicit Connect (no automatic remote access), account availability check, Connecting/Connected/Disconnected and actionable errors; disconnect/reconnect and cleanup on route exit.
- Actual remote display, scaled to container without upscaling; resize/fullscreen fitting; mouse and scaled coordinates, touchscreen input, focused keyboard and key release on blur.
- Bidirectional text clipboard, modal editor, send/focus restoration, incoming MIME filter and bounded accumulation; fullscreen toggle and browser failure message. Existing backend owns credentials and websocket authorization.
- The terminal is in `AppShell.tsx`/`TerminalPane.tsx`, independent of Desktop. Its full migration remains required under shared shell/navigation: multiple sessions/new/close, hide/reopen retaining sessions, keyboard tabs, draggable/keyboard splitter, TTY input/output, Unicode-safe paste chunks, acknowledgements/backpressure, dimensions/status/exit/error and cleanup. This is not completed by the remote viewer.

### Desktop review and verification

- Shared `openDesktopSession` now serves both UIs: the existing pinned Guacamole client renders the actual display, fits without upscaling, handles scaled mouse/touch and focused keyboard, releases keys on blur and cleans up the owned tunnel/display/observer/listeners. API base URLs remain supported in React. The native page lazy-loads its own viewer asset and uses a compact options sheet.
- Parity review covered all predecessor route actions/states and direct input/clipboard/fullscreen behavior. The independent shell terminal remains explicitly pending above. Fresh route parity review found no remaining gaps.
- Implementation review fixed a rejected viewer-loader promise preventing retries, cancellation/stale access reads and profile changes during connection setup, clipboard draft loss from incoming updates, and the predecessor Guacamole StringReader/StringWriter corruption of four-byte Unicode. Shared standard TextDecoder/TextEncoder streams preserve split UTF-8 characters and keep the existing bounded incoming clipboard behavior. Fresh implementation review found no remaining concrete issues.
- `check-desktop.mjs` passed using the real native Go server and real pinned Guacamole library with isolated protocol/API fixtures: actual canvas pixels, scaled mouse/touch/keyboard, split-chunk Unicode clipboard in both directions, local draft retention, fullscreen success/failure, unavailable/failed access retry, delayed-access cancellation and account-switch races, remote disconnect/reconnect, route-exit cleanup and 320/390/1280px geometry. Screenshots inspected at phone and desktop sizes.
- Viewer-loader recovery tests passed (2 cases); native module lint and TypeScript checks passed. The predecessor Desktop integration suite passed (3 tests) against freshly rebuilt assets; the required repository gate runs with the commit. Native Desktop is included in `ui:check`.

## Files predecessor inventory

- `FilesView.tsx`: shared workspace root/current path, breadcrumbs, root/parent/subdirectory shortcuts; single selection, double-click file/folder opening, folder metadata/open action; Name/Size/Updated sorting with direction and aria-sort, folders first, unknown values last and date/timezone/name tie handling; sorting/selection retained on refresh/navigation.
- Previews: image/raw URL and type/size/date; binary size/date and Open Raw; text language/size with CodeMirror and save/dirty states. Truncated files and managed identity revisions are read-only with explanatory notices; loading/error/empty states.
- Actions: Refresh, new file/folder, multiple uploads, copy @/ path, rename, delete with file/folder confirmation, save; dirty discard confirmation before selection/navigation; canonical refresh and actionable failures. File/path/date/size/language helpers stay shared.
- Native implementation also retains drafts and uncertain upload progress without replaying completed writes, protects profile changes and stale reads, and preserves healthy listings/previews on partial failures. Use temporary real Go-backed workspace fixtures for mutation checks.

### Files review and verification

- Native `/files` retains the complete predecessor navigation and sorting, selection/double-click and keyboard opening, folder metadata, image/text/binary previews, raw links, language-aware editor, managed/truncated read-only rules, save/dirty guards and all file/folder/upload/rename/delete/copy/refresh actions. Extracted sorting/path helpers serve both UIs; native text editing reuses the existing custom CodeMirror element.
- Parity review traced FilesView, its complete action/client calls and the shared format/language helpers. Fresh comparison found no remaining capability gaps. Phone table columns retain readable filenames; desktop shows list/preview side by side, and actions use the options sheet.
- Implementation review fixed read/selection/save races, background-refresh navigation, duplicate discard prompts on double-click, lost file/create/rename/delete replies, canonical outcome recovery, stale-profile raw/image reads and independent listing/preview failures. Damaged drafts/upload records are retained separately while healthy work continues. Explicit discarded drafts are preserved when damaged-record backup is unavailable.
- Uploads retain file handles in memory and journal pending target paths across reload. Reselection resumes original folders; already-available bytes are compared as streams before another create, including multi-chunk files and interrupted replies. Unknown outcomes are retained without automatic mutation replay; verified completed batches release their file handles and progress UI. Partial failures do not erase pending files.
- Raw API review fixed Unicode/control-character filename header failures and added the optional expected-profile check before opening a stream. Existing callers remain supported.
- `check-files.mjs` passed using a real native Go server and real temporary Go-backed workspace: navigation/sorting, every preview/action, managed/truncated guards, draft/reload and damaged-record retention, failed/lost saves and rename/delete outcomes, recursive folder deletion, image/raw access, partial/lost multi-file uploads and original-folder recovery, read races, account switches/signout, keyboard navigation and 320/390/1280px layout/column checks. Phone/desktop screenshots inspected.
- Native module lint, TypeScript and touched-file ESLint passed. Predecessor sorting and raw API profile/Unicode suites passed (7 tests). Files is included in `ui:check`; the required repository gate runs with this commit.

## Media library predecessor inventory

- `MediaLibrary.tsx`: 48-item pages, total/count/plural/bytes, 200ms search (names/descriptions/people/tags), type/NSFW/source filters resetting page, 30-second refresh, loading/error/empty/filter-empty states; lazy image thumbnails, NSFW blur, file/audio/video kinds and dimensions/source/origin labels.
- All card actions: preview, regenerate with new seed (stable request identity), create video from an image with reference/frame prefill, escaped Markdown copy with copied state, download (concealed content disabled), edit and delete. Upload multiple files independently; preserve partial successes, reset relevant filters/page and refresh when any succeed.
- Shared `MediaAssetDialogs`: image/audio/video/text/other previews, explicit speech-recipe PCM player, text truncation/retry, NSFW reveal/toggle with rollback, metadata/date/people/tags, requested versus submitted generation prompts, download, display, regeneration, editable filename/description/people/tags/NSFW, deletion confirmation and breathing-preset/default warning. Reuse the native chat media viewer and speech element rather than creating another implementation.
- Creation: image/video and available/default model selection; catalog warnings/retry and people identities; all schema field types/options/descriptions/min/max/steps/defaults; basic versus advanced sections; WAN steps/switch-step adjustment; ordered adapter/style selections with search across names/descriptions/tags and strengths; automatic/yes/no NSFW; prompt validation and stable per-payload request IDs across retries.
- References: image/video/audio searches (200ms, 100 results), selected entries retained across search and breathing presets excluded, independent limits plus total limit, start/end frames for WAN, ordered previews with NSFW blur, remove/clear, per-kind reference uploads and errors. Switching kinds/models preserves reference data and resets model-specific parameters as in the predecessor.
- Creation jobs: independent errors/retry, active 1.5-second polling, live completion notices/output buttons, expand by default while active, first five with Show more (+10), model/kind/status/prompt/error/output and cancel; refresh library when jobs disappear or complete. Preserve drafts/receipts, profile isolation, partial failures and interrupted mutations; no real inference in fixtures.

### Media library review and verification

- Native `/media` preserves the predecessor's 48-item library, search and all filters, pagination/count/size, thumbnails/origin/dimensions, every card action and all shared media previews. The existing chat viewer now serves the library too; chat and library share the native PCM speech player. Concealment, display/download, requested/submitted prompts, metadata/people/tags, NSFW rollback, regeneration and breathing-preset deletion warnings are retained.
- Creation preserves image/video catalog defaults and availability, warnings/retry, all schema fields, identities, ordered searchable adapters/strengths, sensitive-content modes, WAN frames/step coupling and ordered image/video/audio references with per-kind/total limits. Extracted pure generation/form/view helpers serve React and native implementations. Jobs retain active polling, expansion/show-more, cancel, live completion notices/outputs and library refresh.
- Parity reviews traced all predecessor route/components and client calls. Fixes covered independently loading selected references when search fails, model/kind transitions, full mobile dialog scrolling and stable per-payload request IDs. Fresh comparison found no remaining capability gaps.
- Implementation reviews fixed stale library/detail/reference/job reads, pre-creation polls hiding accepted jobs, cancellation errors being erased by healthy polls, playback surviving edit/delete/close, profile changes before and after writes, and closed dialogs overwriting saved drafts. Lost metadata/delete replies recover from canonical reads; generation and regeneration retain request identities without automatic replay. Upload recovery compares complete original byte streams and retains partial/unknown work. Damaged drafts/receipts/uploads are isolated, healthy records remain usable, and originals survive failed backup/clear operations. Fresh review found no remaining concrete issues.
- `check-media.mjs` passes against the real native Go server with isolated APIs/streaming speech/WebSocket fixtures, covering pagination/filters, every preview and action, failed/lost metadata/delete/regeneration/creation replies, draft/receipt reload recovery, schema/adapter/WAN/general references, partial/lost library/reference uploads, independent catalog/search/jobs errors, polling/cancel/live outputs, held reads, corrupt records/quota, profile-switch races/sign-out and 320/390/1280px layouts. Library and creation phone/desktop screenshots inspected. No real user data or inference is used.
- Shared form/upload/stream and predecessor chat preview tests: 14 passed. Native Chat messages/view and Go-backed Files browser regressions passed; native module lint, TypeScript and touched-file ESLint passed. Media is included in `ui:check`. The normal repository commit gate runs with this atomic commit; push/restart waits for the remaining menus and final integration checks.
