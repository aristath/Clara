# Remaining native UI migration

Reference: `apps/clara-web/src/shell/nav-items.ts`, `App.tsx` and each route's
components/client calls. Preserve the existing Chat, Calendar and TODO pages.
Work on the existing `feat/ui-refactor` branch. Local lockfile edits and runtime
files are outside this migration.

| Item            | State                 | Parity and review evidence                                                                                                                                                 |
| --------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview        | Complete (`31170cf2`) | LLM Healthy/Offline, selected model/fallback, active user, singular/plural profile count, connected indicator, loading/error/retry, 15-second refresh; phone/desktop.      |
| Profile         | Complete (`5e911783`) | ID/name/PIN editing, reveal/validation/dirty state, interrupted-write retention, profile-safe saves, active-profile label and logout.                                      |
| Playbooks       | Complete              | Native editor, metadata/file CRUD and core fallback, validation, configured reasoning and live run/reconnect/stop; parity, recovery, profile and responsive checks passed. |
| Runs            | Pending               | Include details, events and available run actions.                                                                                                                         |
| Desktop         | Pending               | Include terminal and remote desktop workflows.                                                                                                                             |
| Files           | Pending               | Include all file operations and navigation.                                                                                                                                |
| Media library   | Pending               | Include creation, catalogs, selection and asset actions.                                                                                                                   |
| Memory          | Pending               | Include editor, recall tester and settings.                                                                                                                                |
| Skills          | Pending               | Include editors and enabled state.                                                                                                                                         |
| Settings        | Pending               | Inventory every section and nested editor.                                                                                                                                 |
| Connect         | Pending               | Include connection and device workflows.                                                                                                                                   |
| Diagnostics     | Pending               | Include every inspector and diagnostic action.                                                                                                                             |
| More/navigation | Pending               | Complete vertical destination list and route links; verify legacy redirects.                                                                                               |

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
