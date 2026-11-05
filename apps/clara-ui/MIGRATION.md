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
| Desktop         | Complete              | Remote display/input, bidirectional UTF-8 clipboard and drafts, fullscreen, access/connection recovery and cleanup; native phone/desktop checks passed.                    |
| Files           | Pending               | Include all file operations and navigation.                                                                                                                                |
| Media library   | Pending               | Include creation, catalogs, selection and asset actions.                                                                                                                   |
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
