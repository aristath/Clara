# Native UI integration

M6.5 completed on 2026-11-13.
Implementation baseline: `f1472420da70c17bb301c1eefef1351ae75fa7f1`.
TS predecessor: `195596f93056616a4a953775ac94ea204af0da18`.
Earlier React predecessors are identified in [the UI migration record](../apps/clara-ui/MIGRATION.md).

## Boundary and verification map

Go Core serves every page through the same application authentication boundary.
The browser owns rendering, immediate interaction and recoverable drafts. The
shared tab live client owns the physical activity/chat/playbook/meter socket;
terminal and desktop use their existing separate authenticated transports.
Android loads these same pages and owns only platform handoffs and device proof.
No second domain store, dispatcher or authorization authority is needed.

The `check-*.mjs` checks below serve real Go-rendered templates but generally mock
HTTP APIs and live frames in the browser. They prove interactions and browser
recovery, not the native API integration by themselves. Native HTTP/domain tests
and `src/server/*.e2e.ts` exercise the real Go owners with disposable storage and
controlled external effects. Validation and completed release evidence are recorded below.

| Shipped surface                                                  | API/live boundary and native owner                                                                    | Browser interaction checks                                       | Native integration coverage                                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Chat, history, privacy, edit/revert, outbox, attachments, export | `/api/sessions`, `/api/chat`, queue/steer, messages, assets; conversations, chat/context/media owners | composer, drafts, messages, chat-view/controls/export/lifecycle  | go-host, chat-send/privacy/context-recovery E2E; native conversation/queue/live tests |
| Calendar and TODOs                                               | Calendar/todos/sync/preview; agenda, calendar, todos and automations                                  | calendar, todos                                                  | Native agenda/HTTP tests; assembled page coverage                                     |
| Overview                                                         | Auth/users/settings/health; existing auth, settings and health owners                                 | overview                                                         | Assembled page coverage                                                               |
| Profile                                                          | Auth, users/me; shared auth/profile owner                                                             | profile                                                          | Native auth expected-user/isolation tests; assembled page coverage                    |
| Files, protected code editor, uploads/downloads                  | Files/content/upload; workspace-files and storage                                                     | files, editor                                                    | go-host multipart/readback; native workspace HTTP/security/recovery tests             |
| Media library, dialogs, generation, uploads, playback            | Assets/media-generations/audio; media and retained native effects                                     | media, media-bulk, messages                                      | Native media HTTP/generation/publication tests; assembled page coverage               |
| Playbooks and folder editor                                      | Definitions/files/meta/validate/run; playbook-runtime and Core execution                              | playbooks, editor                                                | playbook-pipeline E2E; native editor/application/stream/recovery tests                |
| Runs, exact cancellation and retry                               | Runs/chat/playbook queue; original execution and canonical run owners                                 | runs                                                             | Native inspection/run/queue tests; assembled page coverage                            |
| Desktop and clipboard/fullscreen                                 | Desktop status + authenticated Guacamole socket; Core desktop owner                                   | desktop                                                          | desktop E2E with controlled guacd frames and native authorization                     |
| Memory handoff                                                   | Same-host Songya admin link; independent Songya authority                                             | memory                                                           | Songya-memory E2E; assembled link coverage                                            |
| Skills and Markdown editor                                       | Skills/agents; instructions and storage                                                               | skills, editor                                                   | Native instruction/editor tests; assembled page coverage                              |
| Settings Runtime, Compaction, Tools and Raw                      | Settings/device/normalize/preferences, models/tools/audio; settings plus existing native owners       | settings                                                         | Native settings/browser-policy/audio tests; assembled page coverage                   |
| Settings Sound library                                           | Sound catalog/validate/confirm/preview/playback; sounds and retained audio owner                      | settings                                                         | Native sounds HTTP/publication/recovery tests                                         |
| Settings Model templates                                         | Model templates load/save/preview; existing template/response owner                                   | settings                                                         | Native template routes and publication tests                                          |
| Settings Identity/history                                        | Identity/versions/restore; identity and existing prepared-write owner                                 | settings                                                         | go-host interrupted identity publication; native identity/version tests               |
| Settings Automation                                              | Automations/runs/decisions; automations and agenda                                                    | settings                                                         | Native automation HTTP/decision/recovery tests                                        |
| Settings Memory                                                  | Recall settings; settings, memory and independent Songya                                              | memory, settings                                                 | Native memory/settings and Songya integration                                         |
| Connect, pairing and revocation                                  | Mobile QR/devices and push; native auth/mobile/notification owners                                    | connect                                                          | mobile-web E2E; native binding/revocation/notification tests                          |
| Diagnostics and inspector                                        | Diagnostics/metrics/activity/subconscious; inspection, telemetry and privacy owners                   | diagnostics, system-bar                                          | Native inspection authorization and metrics/live tests; assembled page coverage       |
| More, navigation, account/theme/global terminal                  | Native pages, auth and terminal; one document shell and native PTY owner                              | more, more-recovery, action menus                                | terminal E2E; native navigation/asset/auth checks                                     |
| Shared live transport and voice controls                         | `/api/live/ws`, foreground voice/focus; live/conversation/audio owners                                | live, voice, notifications-live; live-client unit tests          | go-host restart and chat E2E; native socket cursor/backpressure/profile tests         |
| Browser notifications and service worker                         | Push config/subscriptions/binding status; native notification/auth owners                             | notifications-live; browser/worker SDK doubles                   | Native push registration, binding, logout, retained-result and sender tests           |
| Android wrapper                                                  | Signed challenge/authenticate/session, device-bound web cookies, same pages/APIs                      | WrapperAcceptanceTest and DeviceVaultTest on disposable emulator | mobile-web real TLS/native host; wrapper local acceptance runner                      |

Editor, Guacamole, Alpine, Firebase, QR and emoji libraries retain their actual
browser roles. Vite and Node remain asset/test tooling; M7 tracks the remaining
operational clients. Every data-changing flow retains its existing native
expected-user and authorization gates regardless of browser visibility.

## Integration changes

The native shell now handles Runs navigation without replacing the document or
its terminal/live resources. Files, Skills, Settings and Media reuse the shell's
periodic account checks; each operation retains its native expected-user guard
and before/after authorization checks. Domain refresh and recovery polling stays
where it serves actual work.

Android restores current native paths after its signed session handoff and
handles cold notification intents on the same routes. The existing push
preferences carry a registration generation so a delayed reply or revocation
from an older pairing/consent cannot overwrite the current binding. Browser
foreground delivery rechecks consent and permission after the native binding
reply, suppressing alerts disabled while that reply was in flight. Unavailable
Android Keystore/credential reads retain pairing metadata and retry; they never
clear it or report a missing credential as a successful background registration.

TODO section changes cancel their pending search debounce, preventing it from
superseding a later archive-pagination request. The wrapper acceptance runner
uses the current JSON test configuration instead of its retired environment
override, restores that configuration afterwards, and calls the existing native
bulk device-revocation operation. Disposable native app copies include the sound
library and package metadata required by the pages they actually serve.

## Review, validation and release

The full local unit suite passed
311 files/2,473 checks. The full Core race suite and native UI race suite passed,
as did native vet/filesystem checks. The browser run passed 166 checks and found
the TODO pagination race described above; its affected browser check then passed.
The actual native destination/Settings traversal retained the same document and
one live socket throughout. An additional real editor/Settings check confirmed a
lost accepted file-write reply through canonical readback, with exactly one PUT.

Android unit checks, lint and debug/instrumentation/signed-release builds passed.
Disposable-emulator acceptance passed optical pairing, Keystore persistence and
unavailable-key retention, process restart/expiry/connectivity recovery, selected
uploads and HTTP/blob downloads, logout, device revocation/unpairing, TLS handoff,
Back/rotation/native Files restoration, cold notification navigation and a held
original registration response crossing an explicit re-pair. Firebase used a
controlled installation ID and no real notification was sent. Acceptance evidence
spans the full initial prefix and affected/unrun remainder after fixture fixes.
A private Ubuntu userspace with software graphics resolved a host emulator crash;
no physical phone or independent service was changed.

The final process-restart check passed after removing the runner's redundant
prelaunch; ActivityScenario owns the actual cold start. The final registration
review also fences SDK unregistration after a newer consent or pairing change,
so an older native reply cannot disable the newer registration.

The signed Android release is version `2026.11.13.1` (`26111301`). Its build and
signature are checked locally; installation on a physical phone is not part of
this release. Fixture corrections and affected reruns retain their original observations.

All four reviews found no further issues on unchanged integrated tree
`c4d4bd86f75192629ab5d5c4ed36bc02696b29b3`. Normal commit hooks passed formatting,
lint, documentation, types and the production build. Runtime release
`58623c02be29ad2ebd0a9ed65a8660fca93379a0` is committed, merged, pushed, built,
deployed and verified on `clara.local`.

The native lifecycle drained accepted work before replacing Core and retained
execution. Original opaque and authentication observations and accepted receipts
were restored before Core startup. Unavailable outcomes were retained without
acknowledgement or replay. Canonical data, configuration, customized workflows,
service overrides and independent services were preserved.

One brief read-only check verified loaded artifacts, health, restored admission,
native Runs/TODO pages, mobile status, notification configuration and served
browser assets. Runtime probing stopped at success. The signed Android package
and its v2/v3 signature were verified locally; no physical phone was modified.
This documentation closure requires no runtime restart.
