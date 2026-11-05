# Remaining native UI migration

Reference: `apps/clara-web/src/shell/nav-items.ts`, `App.tsx` and each route's
components/client calls. Preserve the existing Chat, Calendar and TODO pages.
Work on the existing `feat/ui-refactor` branch. Local lockfile edits and runtime
files are outside this migration.

| Item            | State                    | Parity and review evidence                                                                                                                                            |
| --------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview        | Complete (`31170cf2`)    | LLM Healthy/Offline, selected model/fallback, active user, singular/plural profile count, connected indicator, loading/error/retry, 15-second refresh; phone/desktop. |
| Profile         | Verified; commit pending | ID/name/PIN editing, reveal/validation/dirty state, interrupted-write retention, profile-safe saves, active-profile label and logout.                                 |
| Playbooks       | Pending                  | Include editor, nested files, validation and run actions.                                                                                                             |
| Runs            | Pending                  | Include details, events and available run actions.                                                                                                                    |
| Desktop         | Pending                  | Include terminal and remote desktop workflows.                                                                                                                        |
| Files           | Pending                  | Include all file operations and navigation.                                                                                                                           |
| Media library   | Pending                  | Include creation, catalogs, selection and asset actions.                                                                                                              |
| Memory          | Pending                  | Include editor, recall tester and settings.                                                                                                                           |
| Skills          | Pending                  | Include editors and enabled state.                                                                                                                                    |
| Settings        | Pending                  | Inventory every section and nested editor.                                                                                                                            |
| Connect         | Pending                  | Include connection and device workflows.                                                                                                                              |
| Diagnostics     | Pending                  | Include every inspector and diagnostic action.                                                                                                                        |
| More/navigation | Pending                  | Complete vertical destination list and route links; verify legacy redirects.                                                                                          |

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
