# Native API closure

M7.1 completed on 2026-11-13. Implementation baseline:
`59794afd6f1014bf64dbd37bb7f4acbb76679104`.

## Ownership and callers

The generated [method/path inventory](api-routes.md) names current dispatch
sources, including the three WebSocket upgrades. This table maps each group to
its actual owner, consumers and meaningful current checks. Sources below are
relative to `packages/core` unless a package or browser path is named.

All public requests cross `auth.go` before application dispatch. Signed browser
identity takes precedence over service-user selection. Expected-user headers
reject stale profile writes; terminal/desktop also check their expected-user
query. The inspector requires the primary authenticated browser identity even
when service credentials select another effective profile. A visible or enabled
browser control grants no permission.

Mobile proof/handoff and phone bearer routes have their own admission contracts;
[API authentication](api.md#authentication) describes them explicitly. The
loopback exceptions for memory, playbook queue and chat media depend on the
actual peer. Forged owner headers never grant the private Unix transport's
capabilities. WebSocket upgrades require matching Origin and signed cookies.

| Group             | Go owner / dispatch                                                                      | Current consumers                                               | Current behavioral coverage                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| activity          | `domains/live_http.go`, activity bus, `inspection_http.go`                               | Shared browser live client; SSE clients; diagnostic emit client | `live_http_test.go`, `live_socket_test.go`, `inspection_http_test.go`; native live browser checks                      |
| agents            | `handler.go`, instructions owner and agent composition                                   | Composer, tool catalogue, settings                              | Instruction/tool-registry native tests; real native page/browser checks                                                |
| assets            | `media_http.go`, shared media catalogue and native codec/publication                     | Composer uploads, Android file handoff, media previews          | `media_files_test.go`, `media_upload_test.go`, `media_effects_test.go`; go-host/mobile-web E2E                         |
| audio             | `audio_http.go`, `sounds.go`, `voice_http.go`; retained audio executor                   | Voice controls, Settings, speech replay, playback and meters    | `audio_http_test.go`, sound/voice native checks; shared live meter and browser checks                                  |
| auth              | `auth_routes.go`, native auth owner                                                      | Browser login/logout, Android signed session                    | `auth_test.go`, mobile-web E2E, signed wrapper acceptance                                                              |
| automations       | `automation_http.go`, automations/agenda and retained mutation owner                     | Settings automation editor and run decisions                    | `automation_http_test.go`, automation service/publication tests                                                        |
| calendar          | `agenda_http.go`, calendar and sync service                                              | Calendar page and refresh/sync clients                          | `agenda_test.go`, calendar sync/native package tests; calendar browser check                                           |
| chat              | `chat_http.go`, `chat_queue_http.go`, `live_http.go`; conversation/response/queue owners | Composer, background/operational HTTP clients, reconnect        | `chat_http_test.go`, `chat_queue_http_test.go`, chat recovery/privacy/live tests; chat-send/context/privacy E2E        |
| chat-embeddings   | `handler.go` intentional HTTP 410                                                        | Retired external callers only                                   | Current chat-embeddings rejection check; no indexer or replacement store                                               |
| desktop           | `domains/desktop.go`, retained Guacamole connection                                      | Desktop browser component                                       | `desktop_test.go`, desktop E2E, native authorization/connection checks                                                 |
| diagnostics       | `handler.go`, `diagnostics.go`, existing MCP/config/telemetry owners                     | Diagnostics and health inspector                                | `inspection_http_test.go`, observability tests; real native destination traversal                                      |
| display           | `display_http.go`, retained display/attention/audio owner                                | Phone display bearer client, settings and media actions         | `display_http_test.go`, phone token/privacy/gallery/range/recovery checks                                              |
| events            | `agenda_http.go`, shared agenda/event owner                                              | Calendar editor and native HTTP clients                         | `agenda_test.go`, event/agenda package tests; calendar browser check                                                   |
| files             | `handler.go`, `files.go`, workspace-files/storage                                        | Files page/editor/upload/download and toolbox readers           | `files_test.go`, workspace package tests; actual native editor lost-reply reconciliation                               |
| health            | `handler.go`, `health.go`, native dependency probes                                      | Overview, diagnostics, service checks                           | `diagnostics_test.go`, assembled HTTP checks; release readiness proof                                                  |
| identity          | `handler.go`, identity prepared-write/publication owner                                  | Settings identity editor/history/restore                        | `identity_test.go`, identity package tests; interrupted identity publication E2E                                       |
| live              | `domains/live_socket.go`, one activity/chat/playbook/meter multiplexer                   | One shared socket per browser tab                               | `live_socket_test.go`; reconnect/reconciliation/browser checks and real same-document one-socket traversal             |
| media             | `media_http.go`, one media catalogue, deletion/publication owners                        | Media library, message previews and edits                       | Native media deletion/retention/catalogue/effect tests; browser media checks                                           |
| media-generations | `media_generation_http.go`, native generation/job/resource owners                        | Media creation/regeneration dialogs and job cancellation        | Native generation input/HTTP/image/video/provider/publication tests; media browser checks                              |
| memory            | `memory_http.go`, Songya query and retained MCP write                                    | Recall/configuration/inspection HTTP clients; Songya admin link | `memory_http_test.go`, Songya-memory E2E; accepted-write/cleanup/Core-loss checks                                      |
| messages          | `conversations.go`, conversation mutation/privacy owner                                  | Message reaction controls and current HTTP clients              | `conversations_test.go`, reaction/privacy checks and chat browser checks                                               |
| mobile            | `auth_routes.go`, native auth/mobile owner and tunnel supervisor                         | Connect page, signed Android wrapper                            | `auth_test.go`, native mobile tests, mobile-web E2E and disposable wrapper acceptance                                  |
| playbook-queue    | `playbook_http.go`, native queue/admission owner                                         | Browser/native HTTP batch clients and operators                 | `playbook_http_scope_test.go`, queue/publication/recovery checks                                                       |
| playbooks         | `playbook_editor_http.go`, `playbook_http.go`, definition/execution owners               | Playbooks editor, manual run/SSE/finite-receipt clients         | `playbook_editor_http_test.go`, HTTP scope/authorization tests; pipeline E2E; encoded-folder application check         |
| push              | `domains/notifications.go`, auth binding and retained sender                             | Browser foreground/service worker, Android registration         | `notifications_test.go`, provider/binding/logout/recovery tests; browser SDK doubles and disposable wrapper acceptance |
| runs              | `live_http.go`, native live-run and canonical inspection owners                          | Runs page, cancellation/retry and stream reconnect              | `live_http_test.go`, native inspection/privacy/recovery checks; Runs browser/native traversal                          |
| sessions          | `conversations.go`, `memory_http.go`, conversation/context owners                        | History/composer/edit/export/privacy/read/context clients       | Conversation/export/recovery/privacy tests, `memory_http_test.go`; chat browser/E2E                                    |
| settings          | `handler.go`, `settings.go`, settings/template and retained reconciliation owners        | Nested Settings editors, operator/native clients                | `settings_test.go`, browser-policy/sound tests; real native Settings save/readback                                     |
| skills            | `handler.go`, instruction overlay owner                                                  | Skills editor, composer and discovery                           | Instructions and native handler checks; Skills/editor browser checks                                                   |
| subconscious      | `inspector_http.go`, primary-cookie inspector                                            | Diagnostics private-session inspector                           | `inspector_http_test.go`, native privacy/context tests; inspector browser checks                                       |
| system            | `inspection_http.go`, `telemetry.go`, native telemetry/power owner                       | Diagnostics/system bar and explicit power action                | `inspection_http_test.go`, telemetry tests and system-bar browser check                                                |
| terminal          | `application.go`, `terminal.go`, retained process/PTY owner                              | Global terminal Web Component                                   | Native process/terminal authorization/cleanup tests; terminal E2E                                                      |
| todos             | `agenda_http.go`, shared todo/agenda/automation owner                                    | TODO page, calendar and current HTTP clients                    | `agenda_test.go`, native todo/publication tests; full TODO interaction/recovery check                                  |
| tools             | `inspection_http.go`, native registry/settings/MCP owners                                | Settings tool permissions, diagnostics and model discovery      | `inspection_http_test.go`, tool registry/authorization tests; native Settings traversal                                |
| users             | `auth_routes.go`, native auth/profile owner                                              | Profile editor, login/account switching, service clients        | `auth_test.go`, profile expected-user/recovery tests and browser checks                                                |

The browser client lives in `apps/clara-ui/src/browser/client.js`, with feature
controllers under `templates/components`, notification entries and the shared
live/terminal/desktop clients. Android calls the same native application through
`Authentication.kt`. Operational HTTP callers include `scripts/eval-playbook.mjs`;
remaining test/operator TS facades do not host routes or own application stores.
Their broader retirement stays with M7.2/M7.3/M7.5.

Mutation and failure contracts remain with their existing packages. Conversation
and queue publication retain canonical receipts; playbook, memory, generation,
audio and automation effects retain accepted results across observer loss.
Request cancellation detaches observers or cancels only the resource owned by
that request. Files, identity and definition edits use their existing writers.
Unavailable known sources block a successful empty/deletion/publication result;
damaged individual records remain isolated so healthy work can continue.

## Predecessors, findings and simplification

The original full-route TS source is pinned at
`6c51c7c824b4e72d920668d438e5e0d297f114e1`. Subsequent native ownership and intentional
retirements are recorded in the domain handoffs. Folder editor and final dispatch
comparison uses `0a099f6d721d214ab79f74bc0721b487dc9f610d`, including the TS route
adapter and folder-file wrappers. M6.4/M6.5 browser changes are integrated in the
implementation baseline above. Retired implementations are read from Git only;
no old-source execution, replay suite or historical output inventory is added.

The audit found a dynamic-segment decoding gap in folder-playbook APIs. Browser
clients encode the ID; the application path normalizer preserves reserved URI
characters until a dynamic segment is decoded. The native editor did not decode
those segments, so an existing valid folder ID containing `+` or `%` could be
listed but not opened/edited through the same client. Editor dispatch now decodes
each segment once before calling the existing definition owner. Filename and
folder traversal restrictions remain enforced by that owner. The assembled
application test reads, writes and deletes a file in the exact original folder.

The route generator previously omitted all three WebSocket upgrades because it
only recognized quoted method/path pairs. It now also reads the existing upgrade
path dispatch in the two native application entry points. This adds no routing
registry or transport. The API guide also corrects its incomplete public-route
list and obsolete memory deletion/dedup/reinforcement claims.

The Node application host, fallback, private TCP listener and TS route modules
were already removed by M5.10. `path.go` still retained an unused original-URL
context and forwarding accessor; they are removed. Native normalization retains
its existing URL/security behavior. The terminal proxy remains necessary: it
connects Core's authenticated socket to the one retained Go PTY owner over Unix,
without another application listener or execution authority.

## Review, validation and release

The complete repository
Go filesystem/race/vet gate passed, including the assembled application check
for encoded-folder canonical read/write/delete. All 311 unit files and 2,473
unit checks passed. The browser run passed 167 checks and one existing skip;
one chat-pagination scroll-anchor assertion failed. That case then passed
unchanged in isolation and in the full 29-check Chat file. Original failure and
both affected results remain recorded; no product cause or UI repair is claimed,
and no assertion, skip or deadline was changed to obtain those passes.

Production/native fixture builds, types, full lint, documentation generation and
checks passed. The ownership table covers exactly the 35 current generated API
groups, with 125 distinct paths and 183 method/path pairs. Native and browser
fixtures use disposable data and controlled providers; no live inference,
notification or real-device operation was used.

All four reviews found no further issues on unchanged integrated tree
`fc119ef95d9f0a57061af5858ce9e0a85533381a`. Normal format/lint/Go format,
documentation, type and production-build commit hooks passed without changing
that tree. Runtime release `07389569a3109fe2522bc2f3921cb1d438895b44` is committed,
merged, pushed, built, deployed and verified on `clara.local`.

The native lifecycle drained accepted work before replacing either owner.
Original opaque/authentication observations and accepted receipts were restored
before Core startup. Unavailable outcomes remained retained without acknowledgement
or replay. Canonical data, configuration, customized workflows, service overrides
and independent services were preserved.

One brief read-only check verified loaded artifacts, health, restored admission,
native playbook catalogue and encoded-folder file reads, and served browser
assets. It started no effect or publication; runtime probing stopped at success.
M7.2–M7.8 remain separately tracked. This documentation closure requires no restart.
