# Native operational entry points

M7.2 completed on 2026-11-13. Implementation baseline:
`eb986f96a69397de8d7ab8eb5e477a1a681b88dd`.

The entry inventory below records the M7.2 release. The subsequent
[M7.3 handoff](go-bridge-retirement-handoff.md) updates the current tooling
inventory after retiring its worker bridges, adapters and unused cooking QA client.

## Entry points and owners

| Responsibility                | Current entry and owner                                                                                                          | Contract and coverage                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SOUL update/reactions         | `.bin/clara-soul update/count/list/mark/inspect`; Core SOUL runtime, identity and conversation owners                            | Existing profile/threshold/limit flags, JSON results, reviewed-row input, retained invocation IDs, publication/ACK and cancellation stay native. `cmd/soul/main_test.go`, SOUL runtime/recovery and process-loss checks cover them. No offline SOUL writer or second scheduler.                                                                                            |
| Chat-memory review            | Intentionally retired with the legacy memory engine                                                                              | No current script, startup hook or caller remains. Songya owns long-term memory and retrieval; this milestone does not restore the old review scheduler or alter persisted historical fields.                                                                                                                                                                              |
| Songya/calendar configuration | `.bin/clara-configure songya [store]` and `calendar-sync /absolute/python`; `core.Configure` and existing domain/settings owners | Running Core handles online edits. Offline edits require the existing directory claim and absence of a retained executor. Lost online replies never trigger an offline fallback. Existing server fields, flatpak arguments, paths and settings formats survive. `configure_test.go` covers ownership, preserved fields, invalid input, unavailable state and lost replies. |
| Configured-user discovery     | Existing native auth/profile and SOUL discovery owners                                                                           | The unused `configured-users.mjs` export had no current source or copied-workflow consumer. It is removed without adding another sanitizer, profile reader or command. Native profile discovery retains positive observations and per-profile recovery.                                                                                                                    |
| Development startup           | `npm run dev` builds once, then invokes `.bin/core --run --dev`                                                                  | The existing Go launcher owns Core/executor recovery and the browser asset watcher. Binary rebuilds replace Core alone. Watcher exit or signal triggers native drain, then Core/executor shutdown; the watcher is joined. Launcher checks use controlled role/build-tool processes.                                                                                        |
| Production boot/update        | Native Core/executor units; tracked and installed updater                                                                        | Production units start Go directly. npm/Node in the updater builds committed binaries/browser assets, without hosting application policy or a listener. Effective unit/settings overrides remain protected during release.                                                                                                                                                 |

The existing Go launcher gains one optional build child in development mode;
there is no new supervisor, command framework, store or configuration authority.
`--run` and `--run --watch` remain Go-only. `--run --dev` implies binary watching
and starts `node scripts/ui-assets.mjs --watch` directly, removing the additional
Node application supervisor and npm watcher wrapper. Asset failure preserves
its positive exit code; normal shutdown waits for accepted application work.
The existing owner request/Unix peer guards remain in place.

## Remaining Node roles

1. Browser asset compilation/watch through `scripts/ui-assets.mjs`, Vite and
   required frontend libraries. Go serves the generated assets; editable
   JavaScript playbooks execute through the existing native JavaScript runtime.
2. Build/test command orchestration: npm, native builds/checks, documentation
   generation/checks, lint, formatting, TypeScript checking and Vitest/Playwright.
3. Disposable native/browser fixtures and current test clients, including private
   IPC worker bridges. M7.3/M7.5 track their retirement and coverage transfer;
   they do not run as production application owners.
4. Explicit optional QA clients `eval-cooking.mjs` and `eval-playbook.mjs` retain
   their actual test role. Cooking uses native model/tool owners through current
   test adapters; playbook evaluation calls native HTTP validation. Manual live
   model QA requires its own authorization and is never part of automated tests
   or deployment verification. Their remaining adapter cleanup is M7.3/M7.5.
5. Independent third-party MCP/services retain their own runtimes. Their native
   Clara configuration/client ownership does not authorize a Node application
   host inside Clara.

Systemd/startup declarations, npm entries and dynamically invoked first-party
scripts use the native operational entries above. Customized files remain outside
this implementation change.

## Predecessors and cleanup

The current development wrapper and unused discovery module were read directly
at `eb986f96a69397de8d7ab8eb5e477a1a681b88dd`. SOUL script comparison uses
`c1d7c8261053ddc7eba7fe530005bf5cc0e333d2`, before their M5.3 retirement.
Configuration scripts were read from the parent of `27e39571`, their native
configuration cutover. Existing Go commands preserve those completed handoffs;
they are not reimplemented. No retired source is retained or executed.

The Node development wrapper and unused configured-user module are removed.
No dependencies or backing stores are added. Development, package and relevant
configuration/handoff documentation now identify the actual native entry points.
M7.3–M7.8 remain separately tracked.

## Review, validation and release

Runtime release `e2f49f23d89880b9ad36042b4517d1a140925ac8` is merged, pushed,
deployed and verified. All four reviews are clear on unchanged integrated tree
`836f6974479380c344df7a05d7f77eefb34947a8`. Normal hooks changed no source.

Workstation validation passed the full native filesystem/race/vet gate, 2,473
unit checks, 168 browser checks, documentation, types, lint and production build.
The browser suite retained its existing fixture-conditional cookie-clock skip;
this task added no skips, weakened assertions or extended deadlines. Launcher
coverage includes Node-unavailable native modes, development binary replacement,
asset exit-status preservation, missing build tooling and Core recovery during
drain with the original executor. Existing disposable SOUL/configuration and
actual Core-loss checks remain intact. No live inference, maintenance updates,
real notifications or device operations were used for validation.

One brief read-only check verified running binaries, health, native SOUL
inspection, admission and served browser assets. Runtime probing stopped at
success. The native lifecycle drained accepted work before handover and preserved
original observations, accepted receipts, pending outcomes, canonical data,
configuration, customized workflows and independent services. This documentation
closure changes no runtime code and needs no further restart.
